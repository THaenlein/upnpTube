import './dial.js';

import MediaRendererClient from 'upnp-mediarenderer-client';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import YouTubeCastReceiver, {
    Player,
    PLAYER_STATUSES,
    RESET_PLAYER_ON_DISCONNECT_POLICIES
} from 'yt-cast-receiver';
import { RendererDataStore } from './dataStore.js';

// Use ports 3000, 3001, 3002 etc for successive YTCRs
const YTCR_BASE_PORT = 3000;

// Use port 800n for the HTTPS->HTTP proxying of the media
const PROXY_BASE_PORT = 8000;

// How long to wait before retrying a renderer whose device description did not
// answer. Configured renderers can be unreachable when upnpTube starts.
const SETUP_RETRY_DELAY = 60000;

// How often the media proxy follows a redirect from googlevideo before it
// gives up on one attempt (the chains are routinely two to three hops long),
// how many fresh URLs it resolves in total, how long it waits between them,
// how often and how long it retries a URL that is not yet valid at the edge,
// how long it waits for an edge to answer, and how long it tolerates silence
// while the stream is running.
const MAX_MEDIA_REDIRECTS = 8;
const MAX_MEDIA_ATTEMPTS = 3;
const MEDIA_RETRY_DELAY = 500;
const MEDIA_URL_SETTLE_ATTEMPTS = 5;
const MEDIA_URL_SETTLE_DELAY = 500;
const MEDIA_CONNECT_TIMEOUT = 10000;
const MEDIA_IDLE_TIMEOUT = 15000;
const MAX_STREAM_RESUMES = 5;

// googlevideo signs its URLs for the client address that requested them.
// Resolve the initial URL over IPv4, which is available on every LAN and does
// not depend on the host's IPv6 routing; the retry path falls back to IPv6.
const PREFERRED_MEDIA_ADDRESS_FAMILY = 4;

// yt-cast-receiver persists the screen identity per receiver. Keep each
// renderer's store in its own directory under the user's home directory.
const DATA_DIR = path.join(os.homedir(), '.upnptube');

/**
 * Convert a dotted IPv4 address to an unsigned 32-bit integer.
 */
function ipv4ToInt(address) {
    return address.split('.').reduce((result, octet) => ((result << 8) + Number(octet)) >>> 0, 0);
}

/**
 * Find the local IPv4 address that is in the same subnet as the remote host.
 * Renderers must be able to reach the proxy, so URLs cannot use os.hostname(),
 * which usually only resolves on this machine itself.
 */
function localAddressFor(remoteHost) {
    const target = net.isIPv4(remoteHost) ? ipv4ToInt(remoteHost) : null;
    var fallback = null;

    for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses || []) {
            if (address.family !== 'IPv4' || address.internal) continue;

            if (fallback === null) fallback = address.address;

            if (target !== null) {
                const mask = ipv4ToInt(address.netmask);
                if ((target & mask) === (ipv4ToInt(address.address) & mask)) {
                    return address.address;
                }
            }
        }
    }

    return fallback;
}

/**
 * Address family to connect with for a signed googlevideo URL.
 * googlevideo URLs are locked to the IP address that requested them, so we
 * must use the same address family (IPv4 or IPv6) that yt-dlp used.
 * Returns 0 when the URL carries no IP.
 */
function addressFamilyOf(url) {
    const signedIp = url.searchParams.get('ip');
    return net.isIPv4(signedIp) ? 4 : net.isIPv6(signedIp) ? 6 : 0;
}

/**
 * Whether an IP address belongs to one of this host's interfaces.
 * An IPv4 media URL names the public NAT address, which is not local; an IPv6
 * URL normally names the address itself, so we can bind to it.
 */
function isLocalAddress(candidate) {
    for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses || []) {
            if (address.address === candidate) return true;
        }
    }

    return false;
}

/**
 * Fetch a signed googlevideo URL and follow its redirects.
 *
 * `hops` collects "status@host" entries so a failure can name the server that
 * rejected the request. The callback gets either an error or a readable
 * upstream response.
 */
function followMediaRedirects(url, family, hops, redirectsLeft, callback, startOffset = 0, settleAttemptsLeft = MEDIA_URL_SETTLE_ATTEMPTS, originalUrl = null) {
    // Redirect targets can point at an edge that rejects the URL outright.
    // Retrying the URL that yt-dlp signed lets the load balancer pick another
    // edge, while still following a target that happens to be usable.
    const retryUrl = originalUrl || url;

    const options = {
        headers: { range: `bytes=${startOffset}-` },
        timeout: MEDIA_CONNECT_TIMEOUT
    };

    // Redirect targets may lose the `ip` parameter, but they are still bound
    // to the family of the URL that was signed. Carry it through the chain.
    family = family || addressFamilyOf(url);
    if (family) options.family = family;

    // googlevideo rejects a signed URL when it is fetched from another address
    // than the one in its `ip` parameter.
    const signedIp = url.searchParams.get('ip');
    if (signedIp && isLocalAddress(signedIp)) options.localAddress = signedIp;

    // Redirect targets are still https in practice, but honour the scheme.
    const client = url.protocol === 'http:' ? http : https;

    // A destroy() fires 'error' as well, and a response error after we already
    // handed the stream out must not call the callback a second time.
    let settled = false;
    const finish = function(err, response) {
        if (settled) return;
        settled = true;
        callback(err, response);
    };

    const request = client.get(url, options, function(response) {
        const status = response.statusCode;
        const location = response.headers.location;
        const hop = `${status}@${url.hostname}`;
        if (hops[hops.length - 1] !== hop) hops.push(hop);

        if (status >= 300 && status < 400 && location) {
            response.resume();

            if (redirectsLeft <= 0) {
                finish(new Error(`redirected too often (${hops.join(' ')})`));
                return;
            }

            followMediaRedirects(new URL(location, url), family, hops, redirectsLeft - 1, finish, startOffset, settleAttemptsLeft, retryUrl);
            return;
        }

        // A resume must start at the exact byte offset. A server that ignores
        // the Range header would replay the whole file into ffmpeg.
        if (startOffset > 0 && status === 200) {
            response.resume();
            finish(new Error(`media server ignored range request (${hops.join(' ')})`));
            return;
        }

        if (status !== 200 && status !== 206) {
            // googlevideo explains rejects in the body; keep a short excerpt.
            let body = '';
            const fail = function() {
                // A signed URL answers 403 until it reaches the serving edge,
                // and 503 while that edge is not ready. Retry the original URL:
                // a redirect target can be a permanently rejected edge while
                // the original URL becomes usable.
                if ((status === 403 || status === 503) && settleAttemptsLeft > 1) {
                    if (settled) return;
                    settled = true;

                    setTimeout(function() {
                        followMediaRedirects(retryUrl, family, hops, redirectsLeft, callback, startOffset, settleAttemptsLeft - 1, retryUrl);
                    }, MEDIA_URL_SETTLE_DELAY);
                    return;
                }

                const detail = body.replace(/\s+/g, ' ').slice(0, 200);
                finish(new Error(`media server returned ${status} (${hops.join(' ')})${detail ? ': ' + detail : ''}`));
            };

            response.setEncoding('utf8');
            response.on('data', function(chunk) {
                if (body.length < 200) body += chunk;
            });
            response.on('end', fail);
            response.on('error', fail);
            return;
        }

        // The body is consumed by the caller, which applies its own idle
        // timeout. The socket timeout must not fire while it streams.
        request.setTimeout(0);
        finish(null, response);
    });

    request.on('timeout', function() {
        const trail = hops.length ? ` (${hops.join(' ')})` : '';
        request.destroy(new Error(`no answer from ${url.hostname} within ${MEDIA_CONNECT_TIMEOUT}ms${trail}`));
    });

    request.on('error', finish);
}

/**
 * Class controlling a single upnp media renderer.
 * It implements yt-cast-receiver.Player so that it can receive and translate casts from YouTube.
 */
class Renderer extends Player {

    constructor(identity, location, index, timeout)
    {
        // Call the Ytcr.Player constructor
        super();

        console.log("Creating new renderer: " + location);
        this.identity = identity;
        this.location = location;
        this.index = index;
        this.timeout = timeout;
        this.stream = null;
        this.playGeneration = 0;
        this.streamServer = null;
        this.volume = null;
        this.position = 0;
        this.duration = 0;
        this.disposed = false;
        this.setupRetryTimer = null;
        this.disposalPromise = null;
        this.expectStop = false;
        this.expectStopTimer = null;
        this.transportStoppedHandler = () => this.handleTransportStopped();
        this.transportErrorHandler = err => {
            console.log(`[${this.friendlyName || this.location}]: Renderer event error: ${err.message}`);
        };

        // Each renderer gets its own store so screen identities and cached
        // settings from one receiver never leak into another.
        this.dataStore = new RendererDataStore(DATA_DIR, identity);
        this.refresh();

        // Instantiate the mediarender client. The AVTransport subscription
        // that reports the end of a track is set up once the device has
        // answered, so a renderer that is not reachable at startup can still
        // be subscribed after setup succeeds.
        this.client = new MediaRendererClient(location);
        this.client.on('error', this.transportErrorHandler);

        // No errors so far
        this.error = false

        // Get device details
        const obj = this;
        const setup = function() {
            obj.client.getDeviceDescription(function(err, description) {
                // The renderer may have been removed before the description
                // arrived. Do not start a cast receiver for a forgotten device.
                if (obj.disposed) return;

                if (err) {
                    console.log("Failed to get device description from " + obj.location + ", retrying");
                    obj.setupRetryTimer = setTimeout(setup, SETUP_RETRY_DELAY);
                    return;
                }

                // Create a friendly string from the above, which we will name the YouTube cast receiver
                // e.g. "Living Room (Pure Jongo A2)"
                const friendlyName = description.friendlyName;
                const manufacturer = description.manufacturer;
                const modelName = description.modelName;
                obj.friendlyName = `🔊 ${friendlyName} (${manufacturer} ${modelName})`;
                console.log(`[${obj.friendlyName}]: New renderer created, timeout ${obj.timeout}`);

                obj.watchTransportStopped();

                // Create a youtube cast receiver. bindToAddresses keeps DIAL on
                // the interface that can reach this renderer; the YouTube app
                // polls that address for liveness.
                const dialAddress = localAddressFor(new URL(obj.location).hostname);
                const options = {
                    dial: {
                        port: YTCR_BASE_PORT + obj.index,
                        bindToAddresses: dialAddress ? [dialAddress] : undefined
                    },
                    device: {
                        name: obj.friendlyName,
                        screenName: obj.friendlyName,
                        brand: manufacturer,
                        model: modelName
                    },
                    dataStore: obj.dataStore,
                    app: {
                        // A locked phone disconnects implicitly; keep playing.
                        resetPlayerOnDisconnectPolicy: RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_EXPLICITLY_DISCONNECTED
                    },
                    logLevel: 'debug'
                };
                obj.ytcr = new YouTubeCastReceiver(obj, options);

                obj.ytcr.on('senderConnect', sender => {
                    obj.dataStore.setActiveTheme(sender.client && sender.client.theme);
                    console.log(`[${obj.friendlyName}]: Sender connected: ${sender.name}`);
                });
                obj.ytcr.on('senderDisconnect', (sender, implicit) => {
                    console.log(`[${obj.friendlyName}]: Sender disconnected${implicit ? ' (implicit)' : ''}: ${sender.name}`);
                });
                obj.ytcr.on('error', err => {
                    console.log(`[${obj.friendlyName}]: Cast receiver error: ${err.message}`);
                });
                obj.ytcr.on('terminate', err => {
                    console.log(`[${obj.friendlyName}]: Cast receiver terminated: ${err.message}`);
                });

                obj.ytcr.start().catch(err => {
                    console.log(`[${obj.friendlyName}]: Failed to start cast receiver: ${err.message}`);
                });
            });
        };
        setup();
    }

    refresh() {
        this.lastSeenTime = Number(process.hrtime.bigint() / 1000000000n);
        console.log("Refreshed renderer " + this.location + " to " + this.lastSeenTime);
    }

    isStale() {
        // If an error occurred in setup, we are stale. The program will delete us and recreate.e
        if (this.error) return true;

        // If we have not been refreshed (i.e. discovered again) in this.timeout, we are stale.
        const now = Number(process.hrtime.bigint()  / 1000000000n);
        if (this.lastSeenTime + this.timeout < now) return true;

        return false;
    }

    /**
     * Point this renderer at a new LOCATION without creating a second cast
     * receiver. A device can change its description URL between announcements
     * while keeping the same UDN.
     */
    updateLocation(location) {
        if (location === this.location) return;

        console.log(`[${this.friendlyName || this.location}]: Location changed from ${this.location} to ${location}`);
        this.location = location;
        this.client.removeListener('stopped', this.transportStoppedHandler);
        this.client = new MediaRendererClient(location);
        this.client.on('error', this.transportErrorHandler);
        this.watchTransportStopped();
    }

    /**
     * Subscribe to AVTransport state once the device is known to be reachable.
     * MediaRendererClient subscribes when the first media event listener is
     * added; adding it here means a slow renderer does not lose its
     * subscription permanently when the first attempt fails.
     */
    watchTransportStopped() {
        if (this.client.listenerCount('stopped') === 0) {
            this.client.on('stopped', this.transportStoppedHandler);
        }
    }

    /**
     * Mark the STOPPED event that the next client.stop() will produce as
     * expected. Without this, stopping for the sender or loading the next
     * track would be mistaken for a finished track and skip another one.
     */
    expectTransportStop() {
        if (this.disposed) return;

        this.expectStop = true;
        if (this.expectStopTimer) clearTimeout(this.expectStopTimer);
        this.expectStopTimer = setTimeout(() => {
            this.expectStop = false;
            this.expectStopTimer = null;
        }, 10000);
        this.expectStopTimer.unref();
    }

    /**
     * Advance the queue when the renderer reports that playback has ended.
     *
     * The YouTube sender extrapolates its progress display from the last
     * position it was sent; it does not ask for the next video itself. When
     * the renderer reaches STOPPED naturally, playing the next queued video
     * here is what keeps a playlist moving.
     */
    handleTransportStopped() {
        if (this.disposed) return;

        if (this.expectStop) {
            this.expectStop = false;
            if (this.expectStopTimer) {
                clearTimeout(this.expectStopTimer);
                this.expectStopTimer = null;
            }
            return;
        }

        if (this.status !== PLAYER_STATUSES.PLAYING) return;

        // A renderer can report STOPPED more than once for one end of track.
        // Advance at most once per stream.
        const stream = this.stream;
        if (!stream || stream.ended) return;
        stream.ended = true;

        console.log(`[${this.friendlyName}]: Playback ended, advancing to next video`);
        this.advanceToNext(stream, 0);
    }

    /**
     * Play the next queued video, retrying if the queue was being refreshed.
     * Player.next() ignores the request while the queue is updating; a retry
     * keeps the end of a track from being lost to that overlap.
     */
    advanceToNext(stream, attempt) {
        if (this.disposed || this.status !== PLAYER_STATUSES.PLAYING || this.stream !== stream) return;

        this.next().then(advanced => {
            if (advanced || this.disposed) return;

            // Still PLAYING and the same stream means the queue was updating.
            // A stopped status or a new stream means next() was handled.
            if (this.status !== PLAYER_STATUSES.PLAYING || this.stream !== stream) return;
            if (attempt >= 3) {
                console.log(`[${this.friendlyName}]: Queue still updating, not advancing`);
                return;
            }

            const timer = setTimeout(() => this.advanceToNext(stream, attempt + 1), 1000);
            timer.unref();
        }).catch(err => {
            console.log(`[${this.friendlyName}]: Unable to advance to next video: ${err.message}`);
        });
    }

    /**
     * Stop the cast receiver and stream server owned by this renderer.
     *
     * The YouTube app lists DIAL servers, so a receiver that keeps running
     * after its renderer is removed makes the same physical device appear
     * again on every re-announcement. Removal must always call dispose().
     */
    dispose() {
        if (this.disposed) return this.disposalPromise || Promise.resolve();
        this.disposed = true;

        const name = this.friendlyName || this.location;
        console.log(`[${name}]: Disposing renderer`);

        if (this.setupRetryTimer) {
            clearTimeout(this.setupRetryTimer);
            this.setupRetryTimer = null;
        }

        if (this.expectStopTimer) {
            clearTimeout(this.expectStopTimer);
            this.expectStopTimer = null;
        }

        if (this.client) {
            // Removing the stopped listener unsubscribes. Keep the error
            // listener attached so a failed UNSUBSCRIBE cannot crash the
            // process from a client we no longer track.
            this.client.removeListener('stopped', this.transportStoppedHandler);
        }

        if (this.stream && this.stream.upstream) {
            this.stream.upstream.destroy();
        }
        this.stream = null;
        this.playGeneration += 1;

        const stopped = [];

        if (this.streamServer) {
            const server = this.streamServer;
            this.streamServer = null;
            stopped.push(new Promise(resolve => {
                server.close(() => resolve());
                if (server.closeAllConnections) server.closeAllConnections();
            }));
        }

        if (this.ytcr) {
            const ytcr = this.ytcr;
            this.ytcr = null;
            stopped.push(Promise.resolve(ytcr.stop()).catch(err => {
                console.log(`[${name}]: Error stopping cast receiver: ${err.message}`);
            }));
        }

        this.disposalPromise = Promise.all(stopped);
        return this.disposalPromise;
    }

    /**
     * Resolve the audio URL of a video with yt-dlp.
     *
     * `family` is 4 or 6 to sign the URL for that address family, or 0 to let
     * yt-dlp choose. The callback always fires: with the URL, or with null
     * when both tools failed.
     */
    getAudioUrl(videoId, family, callback) {
        const obj = this;
        const args = ['-f', 'bestaudio[ext=m4a]', '--get-url'];
        if (family === 4) args.unshift('-4');
        else if (family === 6) args.unshift('-6');
        args.push(`https://www.youtube.com/watch?v=${videoId}`);

        const report = function(audioUrl) {
            console.log(`[${obj.friendlyName}]: Media URL: ${audioUrl}`);
            callback(audioUrl);
        };

        const fallback = function() {
            // An explicitly requested family may be unavailable on this host;
            // let yt-dlp choose before giving up.
            if (family) {
                obj.getAudioUrl(videoId, 0, callback);
            } else {
                callback(null);
            }
        };

        execFile('yt-dlp', args, function(err, stdout) {
            const audioUrl = stdout.toString().trim();
            if (!err && audioUrl) {
                report(audioUrl);
                return;
            }

            console.log(`[${obj.friendlyName}]: Unable to get audio URL using yt-dlp. Using youtube-dl but this is slower!`);
            execFile('youtube-dl', args, function(err, stdout) {
                const audioUrl = stdout.toString().trim();
                if (!err && audioUrl) {
                    report(audioUrl);
                } else {
                    console.log(`[${obj.friendlyName}]: Error getting URL from youtube-dl`);
                    fallback();
                }
            });
        });
    }

    /**
     * Open the media stream for the current track.
     *
     * googlevideo answers with a redirect to a freshly signed URL on another
     * edge server, and an edge that does not carry the stream answers 403.
     * A signed URL is also rejected until it reaches the serving edge: 403
     * until it is accepted, 503 while that edge is not ready. followMediaRedirects
     * retries those statuses a few times before the URL is abandoned. A
     * rejected redirect target sends the retry back to the original URL, so a
     * dead target does not pin the request to one edge. If that still fails,
     * resolve a fresh URL with yt-dlp, switching between IPv4 and IPv6 so a
     * broken or rejected address family does not block playback.
     */
    openStream(attemptsLeft, callback, offset = 0) {
        const obj = this;
        const stream = this.stream;
        const started = Date.now();

        console.log(`[${obj.friendlyName}]: Opening upstream ${stream.url.hostname}` +
                    (offset ? ` at byte ${offset}` : ''));

        followMediaRedirects(stream.url, 0, [], MAX_MEDIA_REDIRECTS, function(err, response) {
            if (!err) {
                console.log(`[${obj.friendlyName}]: Upstream open after ${Date.now() - started}ms` +
                            (offset ? ` from byte ${offset}` : ''));
                callback(null, response);
                return;
            }

            if (attemptsLeft <= 1) {
                callback(err);
                return;
            }

            console.log(`[${obj.friendlyName}]: Media attempt failed: ${err.message}. Resolving a fresh URL...`);

            setTimeout(function() {
                if (obj.stream !== stream) {
                    callback(new Error('track changed while resolving a fresh URL'));
                    return;
                }

                const retryFamily = addressFamilyOf(stream.url) === 6 ? 4 : 6;
                obj.getAudioUrl(stream.videoId, retryFamily, function(audioUrl) {
                    if (!audioUrl) {
                        callback(new Error('unable to resolve a fresh audio URL'));
                        return;
                    }

                    stream.url = new URL(audioUrl);
                    obj.openStream(attemptsLeft - 1, callback, offset);
                });
            }, MEDIA_RETRY_DELAY);
        }, offset);
    }

    /**
     * Create the HTTP server that serves the audio stream to the renderer.
     * It is reused for every track.
     */
    ensureStreamServer() {
        if (this.streamServer) return;

        const obj = this;
        this.streamServer = http.createServer(function(req, res) {
            obj.serveStream(req, res);
        });
        this.streamServer.on('error', function(err) {
            console.log(`[${obj.friendlyName}]: Stream server error: ${err.message}`);
        });
        this.streamServer.on('listening', function() {
            console.log(`[${obj.friendlyName}]: Stream server listening on port ${PROXY_BASE_PORT + obj.index}`);
        });
        this.streamServer.listen(PROXY_BASE_PORT + this.index);
    }

    /**
     * Serve the current track to the renderer.
     *
     * Renderers such as the Panasonic soundbar truncate request URIs at 1024
     * bytes, so the long signed googlevideo URL cannot be handed to them
     * directly (they would request a truncated URL and Google would answer
     * 403). The renderer gets a short token instead, which we expand here.
     *
     * Some renderers (again the Panasonic) cannot play the fragmented MP4
     * (DASH) stream that YouTube serves either. ffmpeg remuxes it to ADTS AAC
     * on the fly, which those devices do accept.
     *
     * The 200 headers go out before the stream is attached. `play` normally
     * opens the upstream before `client.load` and hands it over here, because
     * the soundbar stops if the URL stays silent for a few seconds while
     * googlevideo rejects a freshly signed URL.
     */
    serveStream(req, res) {
        const obj = this;
        const token = req.url.split('?')[0].replace(/^\/+/, '');
        const stream = this.stream;

        const requestStarted = Date.now();
        console.log(`[${obj.friendlyName}]: Proxy ${req.method} ${req.url} from ${req.socket.remoteAddress}`);

        if (!stream || token !== stream.token) {
            console.log(`[${obj.friendlyName}]: Proxy token ${token} does not match ${stream ? stream.token : '(no stream)'}`);
            res.writeHead(404);
            res.end();
            return;
        }

        let upstream = null;
        let ffmpeg = null;
        let closed = false;
        let received = 0;
        let sent = 0;
        let responseReceived = 0;
        let resuming = false;
        let resumesLeft = MAX_STREAM_RESUMES;

        // The renderer starts its playback clock when it receives the response
        // headers. Do not wait for the signed URL here: googlevideo answers 403
        // or 503 until the URL reaches the serving edge, and the soundbar gives
        // up if the headers take longer than a few seconds.
        res.writeHead(200, { 'Content-Type': 'audio/aac' });
        res.flushHeaders();

        const shutdown = function() {
            console.log(`[${obj.friendlyName}]: Proxy response closed after ${Date.now() - requestStarted}ms` +
                        (res.writableFinished ? ' (finished)' : ''));
            if (res.writableFinished) return;
            closed = true;
            if (upstream) upstream.destroy();
            if (ffmpeg) ffmpeg.kill();
        };

        res.on('close', shutdown);
        res.on('error', function(err) {
            console.log(`[${obj.friendlyName}]: Renderer connection error: ${err.message}`);
        });

        const startFfmpeg = function() {
            if (ffmpeg) return;

            ffmpeg = spawn('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-c:a', 'copy', '-f', 'adts', 'pipe:1']);

            ffmpeg.stdout.on('data', function(chunk) {
                sent += chunk.length;
            });

            ffmpeg.stdout.pipe(res);

            // Writing to a closed pipe must not crash the process.
            ffmpeg.stdin.on('error', function() {});

            ffmpeg.stderr.on('data', function(data) {
                console.log(`[${obj.friendlyName}]: ffmpeg: ${data.toString().trim()}`);
            });

            ffmpeg.on('error', function(err) {
                console.log(`[${obj.friendlyName}]: Unable to run ffmpeg: ${err.message}`);
                if (upstream) upstream.destroy();
                if (!closed) res.end();
            });

            ffmpeg.on('close', function() {
                console.log(`[${obj.friendlyName}]: Media stream closed, ${received} bytes in, ${sent} bytes out`);
                if (!closed) res.end();
            });
        };

        const finishStream = function() {
            if (ffmpeg && !ffmpeg.stdin.destroyed) ffmpeg.stdin.end();
        };

        function resume(err) {
            if (closed || obj.stream !== stream) return;
            if (resuming) return;

            if (resumesLeft <= 0) {
                console.log(`[${obj.friendlyName}]: Giving up on media stream after ${received} bytes`);
                finishStream();
                return;
            }

            resuming = true;
            resumesLeft -= 1;
            const offset = received;
            console.log(`[${obj.friendlyName}]: Media stream interrupted after ${offset} bytes` +
                        (err ? `: ${err.message}` : '') + `. Resuming at byte ${offset}...`);

            obj.openStream(MAX_MEDIA_ATTEMPTS, function(resumeErr, next) {
                resuming = false;
                if (resumeErr) {
                    console.log(`[${obj.friendlyName}]: Unable to resume media stream: ${resumeErr.message}`);
                    finishStream();
                    return;
                }
                attachUpstream(next);
            }, offset);
        }

        function attachUpstream(upstreamRes) {
            if (closed || obj.stream !== stream) {
                upstreamRes.destroy();
                return;
            }

            startFfmpeg();
            upstream = upstreamRes;
            const source = upstreamRes;
            responseReceived = 0;

            const expected = Number(source.headers['content-length'] || 0);
            let idleTimer = null;
            let done = false;

            // A stalled upstream would otherwise look like a working stream
            // until the renderer decides on its own that playback is over.
            // Backpressure is not a stall: a renderer that has filled its
            // buffer stops reading, which pauses this upstream. Arm the
            // watchdog only while the upstream is actually flowing, or a
            // healthy stream with a few MB buffered is cut after 15s.
            const armIdle = function() {
                if (idleTimer) return;
                idleTimer = setTimeout(function() {
                    idleTimer = null;
                    source.destroy(new Error(`nothing received for ${MEDIA_IDLE_TIMEOUT}ms`));
                }, MEDIA_IDLE_TIMEOUT);
            };
            const disarmIdle = function() {
                if (idleTimer) {
                    clearTimeout(idleTimer);
                    idleTimer = null;
                }
            };
            const resetIdle = function() {
                disarmIdle();
                armIdle();
            };

            const onData = function(chunk) {
                received += chunk.length;
                responseReceived += chunk.length;
                resetIdle();
            };
            const onError = function(err) {
                if (done) return;
                done = true;
                disarmIdle();
                console.log(`[${obj.friendlyName}]: Media stream failed after ${received} bytes: ${err.message}`);
                detach();
                source.destroy();
                resume(err);
            };
            const onEnd = function() {
                if (done) return;
                done = true;
                disarmIdle();

                const truncated = expected > 0 && responseReceived < expected;
                console.log(`[${obj.friendlyName}]: Upstream ended after ${responseReceived} bytes` +
                            (truncated ? ` of ${expected} (truncated)` : ''));

                detach();
                if (truncated) {
                    resume();
                } else {
                    finishStream();
                }
            };
            const detach = function() {
                disarmIdle();
                source.removeListener('data', onData);
                source.removeListener('pause', disarmIdle);
                source.removeListener('resume', resetIdle);
                source.removeListener('end', onEnd);
                source.removeListener('error', onError);
                source.removeListener('close', disarmIdle);
                source.unpipe(ffmpeg.stdin);
            };

            source.on('data', onData);
            source.on('pause', disarmIdle);
            source.on('resume', resetIdle);
            source.on('end', onEnd);
            source.on('error', onError);
            source.on('close', disarmIdle);
            armIdle();

            // Do not let the pipe end ffmpeg's stdin: a resume feeds the same
            // demuxer from the next byte.
            source.pipe(ffmpeg.stdin, { end: false });
        }

        if (stream.upstream) {
            const ready = stream.upstream;
            stream.upstream = null;
            attachUpstream(ready);
            return;
        }

        this.openStream(MAX_MEDIA_ATTEMPTS, function(err, upstreamRes) {
            if (err) {
                console.log(`[${obj.friendlyName}]: Media request error: ${err.message}`);
                if (!closed) res.end();
                return;
            }

            attachUpstream(upstreamRes);
        });
    }

    /**
     * The methods implementing yt-cast-receiver.Player.
     *
     * yt-cast-receiver calls these and handles notifying the sender apps; do
     * not call notify* methods here.
     */
    async doPlay(video, position = 0) {
        const videoId = video && video.id;
        console.log(`[${this.friendlyName}]: Play ${videoId} at position ${position}s`);
        const obj = this;
        const generation = ++this.playGeneration;

        const audioUrl = await new Promise(resolve => {
            obj.getAudioUrl(videoId, PREFERRED_MEDIA_ADDRESS_FAMILY, resolve);
        });

        // Stop or another play can happen while yt-dlp is resolving.
        if (generation !== obj.playGeneration) return false;

        if (!audioUrl) {
            console.log(`[${obj.friendlyName}]: No audio URL`);
            return false;
        }

        const url = new URL(audioUrl);

        // Create a URL to give to the renderer, served by our proxy on the
        // interface that can reach the renderer.
        const rendererHost = new URL(obj.location).hostname;
        const proxyHost = localAddressFor(rendererHost);
        if (!proxyHost) {
            console.log(`[${obj.friendlyName}]: Unable to determine local address for proxy`);
            return false;
        }

        if (obj.stream && obj.stream.upstream) {
            obj.stream.upstream.destroy();
        }

        const token = crypto.randomBytes(8).toString('hex');
        const stream = { token: token, url: url, videoId: videoId };
        obj.stream = stream;
        obj.ensureStreamServer();

        const proxyPort = PROXY_BASE_PORT + obj.index;
        const rendererUrl = `http://${proxyHost}:${proxyPort}/${token}`;
        console.log(`[${obj.friendlyName}]: Streaming via ${rendererUrl}`);

        // Open the media before telling the renderer to play. The soundbar
        // stops if the URL stays silent for a few seconds, which happens
        // while googlevideo rejects a freshly signed URL.
        console.log(`[${obj.friendlyName}]: Preparing media`);
        const upstream = await new Promise(resolve => {
            obj.openStream(MAX_MEDIA_ATTEMPTS, function(err, upstreamRes) {
                if (err) {
                    console.log(`[${obj.friendlyName}]: Unable to prepare media: ${err.message}`);
                    resolve(null);
                } else {
                    resolve(upstreamRes);
                }
            });
        });

        if (generation !== obj.playGeneration || obj.stream !== stream) {
            if (upstream) upstream.destroy();
            return false;
        }

        if (upstream) {
            stream.upstream = upstream;
            console.log(`[${obj.friendlyName}]: Media ready`);
        }

        const loaded = await new Promise(resolve => {
            // Load and play the URL on the renderer
            const options = { autoplay: true,
                                contentType: 'audio/aac' };
            console.log(`[${obj.friendlyName}]: Loading ${rendererUrl}`);
            obj.client.load(rendererUrl, options, function(err) {
                if(err) {
                    console.log(`[${obj.friendlyName}]: Error loading media:`)
                    console.log(err);
                    if (stream.upstream) {
                        stream.upstream.destroy();
                        stream.upstream = null;
                    }
                    resolve(false);
                }
                else {
                    resolve(true);
                }
            });
        });

        return loaded && generation === obj.playGeneration && obj.stream === stream;
    }

    async doPause() {
        console.log(`[${this.friendlyName}]: Pause`);
        const obj = this;

        return new Promise(resolve => {
            obj.client.pause(function(err) {
                if (err) {
                    console.log(`[${obj.friendlyName}]: Pause error:`);
                    console.log(err);
                    resolve(false);
                } else {
                    console.log(`[${obj.friendlyName}]: Paused`);
                    resolve(true);
                }
            });
        });
    }

    async doResume() {
        console.log(`[${this.friendlyName}]: Resume`);
        const obj = this;

        return new Promise(resolve => {
            obj.client.play(function(err) {
                if (err) {
                    console.log(`[${obj.friendlyName}]: Resume error:`);
                    console.log(err);
                    resolve(false);
                } else {
                    console.log(`[${obj.friendlyName}]: Resumed`);
                    resolve(true);
                }
            });
        });
    }

    async doStop() {
        console.log(`[${this.friendlyName}]: Stop`);

        // When the renderer has already reached STOPPED at the end of a track,
        // asking it to stop again would produce no state change (and possibly
        // no event). next() would otherwise leave an expected stop pending.
        const alreadyStopped = Boolean(this.stream && this.stream.ended);

        if (this.stream && this.stream.upstream) {
            this.stream.upstream.destroy();
            this.stream.upstream = null;
        }
        this.stream = null;
        this.playGeneration += 1;

        if (alreadyStopped) {
            console.log(`[${this.friendlyName}]: Renderer already stopped at end of track`);
            return true;
        }

        this.expectTransportStop();

        const obj = this;
        return new Promise(resolve => {
            obj.client.stop(function(err) {
                if (err) {
                    obj.expectStop = false;
                    if (obj.expectStopTimer) {
                        clearTimeout(obj.expectStopTimer);
                        obj.expectStopTimer = null;
                    }
                    console.log(`[${obj.friendlyName}]: Stop error:`);
                    console.log(err);
                    resolve(false);
                } else {
                    console.log(`[${obj.friendlyName}]: Stopped`);
                    resolve(true);
                }
            });
        });
    }

    async doSeek(position) {
        console.log(`[${this.friendlyName}]: Seek to ${position}s`);
        const obj = this;

        return new Promise(resolve => {
            obj.client.seek(position, function(err) {
                if (err) {
                    console.log(`[${obj.friendlyName}]: Seek error:`);
                    console.log(err);
                    resolve(false);
                } else {
                    console.log(`[${obj.friendlyName}]: Seeked`);
                    resolve(true);
                }
            });
        });
    }

    async doGetVolume() {
        console.log(`[${this.friendlyName}]: getVolume`);
        const obj = this;

        return new Promise(resolve => {
            obj.client.getVolume(function(err, result) {
                if(err) {
                    console.log(`[${obj.friendlyName}]: getVolume error, using last known volume ${obj.volume}:`);
                    console.log(err);
                    resolve({ level: obj.volume === null ? 0 : obj.volume, muted: false });
                } else {
                    const level = Number(result);
                    obj.volume = Number.isFinite(level) ? level : 0;
                    console.log(`[${obj.friendlyName}]: getVolume ${obj.volume}`);
                    resolve({ level: obj.volume, muted: false });
                }
            })
        });
    }

    async doSetVolume(volume) {
        const requested = volume ? Number(volume.level) : 0;
        const level = Number.isFinite(requested) ? requested : 0;
        console.log(`[${this.friendlyName}]: setVolume to ${level}`);
        const obj = this;

        // upnp-mediarenderer-client has no mute control, so the muted flag is
        // not propagated; the device keeps its volume level.
        return new Promise(resolve => {
            obj.client.setVolume(level, function(err) {
                if (err) {
                    console.log(`[${obj.friendlyName}]: setVolume error:`);
                    console.log(err);
                    resolve(false);
                } else {
                    obj.volume = level;
                    console.log(`[${obj.friendlyName}]: Volume set`);
                    resolve(true);
                }
            });
        });
    }

    async doGetPosition() {
        console.log(`[${this.friendlyName}]: getPosition`);

        const obj = this;

        return new Promise(resolve => {
            obj.client.getPosition(function(err, result) {
                if(err) {
                    console.log(`[${obj.friendlyName}]: getPosition error, using last known position ${obj.position}:`);
                    console.log(err);
                    resolve(obj.position);
                } else {
                    const position = Number(result);
                    if (Number.isFinite(position)) obj.position = position;
                    console.log(`[${obj.friendlyName}]: getPosition ${obj.position}`);
                    resolve(obj.position);
                }
            })
        });
    }

    async doGetDuration() {
        console.log(`[${this.friendlyName}]: getDuration`);

        // The renderer reports duration 0 because the proxy stream has no
        // length. The signed URL carries the real duration, which the sender
        // needs for its nowPlaying state.
        if (this.stream) {
            const duration = Number(this.stream.url.searchParams.get('dur'));
            if (Number.isFinite(duration) && duration > 0) {
                this.duration = duration;
                console.log(`[${this.friendlyName}]: getDuration ${duration} (media URL)`);
                return duration;
            }
        }

        const obj = this;

        return new Promise(resolve => {
            obj.client.getDuration(function(err, result) {
                if(err) {
                    console.log(`[${obj.friendlyName}]: getDuration error, using last known duration ${obj.duration}:`);
                    console.log(err);
                    resolve(obj.duration);
                } else {
                    const duration = Number(result);
                    if (Number.isFinite(duration)) obj.duration = duration;
                    console.log(`[${obj.friendlyName}]: getDuration ${obj.duration}`);
                    resolve(obj.duration);
                }
            })
        });
    }
}

export { Renderer };
