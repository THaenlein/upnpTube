#!/usr/bin/env node

import crypto from 'node:crypto';
import { Renderer } from './renderer.js';
import { Ssdp } from './ssdp.js';

// Configuration
const DISCOVERY_PERIOD = 600; // Re-scan for upnp devices every 10m
const PRUNE_PERIOD = 60;    // Check for stale renderers every 60s
const DEFAULT_STALE_TIMEOUT = 300;  // If the renderer does not supply its own value
const CONFIGURED_STALE_TIMEOUT = Number.POSITIVE_INFINITY; // EXTRA_RENDERERS are pinned

// Renderer ports are derived from the renderer identity so a device keeps the
// same port across restarts. The YouTube app caches DIAL device names by
// address, so drifting ports make it show a name from a previous device.
// Start at 30 to stay clear of the old sequential assignments.
const RENDERER_INDEX_MIN = 50;
const RENDERER_INDEX_MAX = 99;

// Create the SSDP client
const ssdp = new Ssdp();

// The list of upnp renderers
const renderers = new Map();
const rendererIndices = new Map();
const usedIndices = new Set();
const pendingDisposals = new Map();

// Handle SSDP responses
ssdp.on('response', function(headers, statusCode, rinfo) {
    // Log any response with a non-200 code
    if(statusCode!=200) {
        console.log("Unexpected SSDP response {status}:");
        console.log(headers);
        console.log(rinfo);
        return;
    }

    console.log('Received SSDP response');
    add_or_update_renderer(headers);
});

// Handle SSDP 'alive' notifications
ssdp.on('alive', function(values) {
    console.log("Received Alive notification")
    add_or_update_renderer(values);
});

// Handle SSDP 'byebye' notifications
ssdp.on('byebye', function(values) {
    console.log("Received Byebye notification")
    remove_renderer(values);
});

// A device is identified by its UDN, the "uuid:..." prefix of the SSDP USN.
// The UDN survives re-announcements and LOCATION changes; the LOCATION is only
// a mutable locator and changes when a device restarts or picks another port.
function rendererIdentity(values) {
    const usn = values.USN;
    if (usn) {
        const udn = usn.split('::')[0].trim();
        if (udn) return udn;
    }
    return values.LOCATION;
}

// Manually configured renderers are keyed by URL until SSDP discovers them and
// the registry can adopt them under the device's stable UDN.
function normalizeLocation(location) {
    try {
        return new URL(location).href.replace(/\/$/, '');
    } catch (err) {
        return location;
    }
}

function configuredIdentity(location) {
    return `configured:${normalizeLocation(location)}`;
}

function find_renderer_by_location(location) {
    const normalized = normalizeLocation(location);
    for (const renderer of renderers.values()) {
        if (normalizeLocation(renderer.location) === normalized) return renderer;
    }
    return null;
}

// Give each renderer identity a deterministic port index so its DIAL location
// (and therefore the name cached by the sender) stays stable across restarts.
function allocateRendererIndex(identity) {
    const existing = rendererIndices.get(identity);
    if (existing !== undefined) return existing;

    const hash = crypto.createHash('sha1').update(identity).digest();
    const span = RENDERER_INDEX_MAX - RENDERER_INDEX_MIN + 1;
    const preferred = RENDERER_INDEX_MIN + (hash.readUInt32BE(0) % span);

    for (let offset = 0; offset < span; offset++) {
        const index = RENDERER_INDEX_MIN + ((preferred - RENDERER_INDEX_MIN + offset) % span);
        if (!usedIndices.has(index)) {
            usedIndices.add(index);
            rendererIndices.set(identity, index);
            return index;
        }
    }

    throw new Error(`No free renderer ports for ${identity}`);
}

// Remove a renderer and keep its port reserved until its servers have closed,
// so a quick re-announcement can safely reuse the same port.
function retire_renderer(identity, renderer) {
    renderers.delete(identity);
    const disposal = renderer.dispose();
    pendingDisposals.set(identity, disposal);
    const cleanup = () => {
        if (pendingDisposals.get(identity) === disposal) pendingDisposals.delete(identity);
    };
    disposal.then(cleanup, cleanup);
}

function add_or_update_renderer(values) {
    // Get the location of the discovered renderer
    const location = values.LOCATION;
    if (!location) return;

    const identity = rendererIdentity(values);

    // A previous instance of this renderer may still be releasing its ports.
    // Wait for it, then process the announcement again.
    const pending = pendingDisposals.get(identity);
    if (pending) {
        pending
            .then(() => {
                if (pendingDisposals.get(identity) === pending) pendingDisposals.delete(identity);
                add_or_update_renderer(values);
            })
            .catch(err => console.log(`Failed to re-add renderer ${identity}: ${err.message}`));
        return;
    }

    // Get the renderer's validity period, as indicated by the "CACHECONTROL" value.
    // e.g.: CACHECONTROL: 'max-age=200'
    var timeout = DEFAULT_STALE_TIMEOUT;
    if(values.CACHECONTROL) {
        const parts = values.CACHECONTROL.trim().split("=");
        if(parts.length == 2 && parts[0]=="max-age") {
            timeout = parseInt(parts[1]);
        }
    }

    let renderer = renderers.get(identity);
    if (!renderer) {
        // A manually configured renderer is keyed by its URL until the device
        // is seen over SSDP. Adopt it under the stable UDN rather than
        // creating a second cast receiver for the same device.
        const configuredKey = configuredIdentity(location);
        const configured = renderers.get(configuredKey);
        if (configured) {
            renderers.delete(configuredKey);
            renderers.set(identity, configured);
            const index = rendererIndices.get(configuredKey);
            if (index !== undefined) rendererIndices.set(identity, index);
            renderer = configured;
        }
    }

    if (renderer) {
        // We have a renderer with this identity, refresh it. The device may
        // have moved to a new LOCATION, so update the client URL too.
        renderer.updateLocation(location);
        renderer.refresh(timeout);
    } else {
        // We did not find a renderer with this identity, so create one
        const renderer = new Renderer(identity, location, allocateRendererIndex(identity), timeout);
        renderers.set(identity, renderer);

    }
}

// Register renderers from EXTRA_RENDERERS (comma- or newline-separated
// description URLs). Some devices serve dmr.xml over HTTP but never advertise
// over SSDP, so they cannot be discovered normally. These renderers are
// pinned: SSDP silence must not remove them.
function add_configured_renderers() {
    const locations = (process.env.EXTRA_RENDERERS || '')
        .split(/[,\n]/)
        .map(location => location.trim())
        .filter(Boolean);

    for (const location of locations) {
        let url;
        try {
            url = new URL(location);
        } catch (err) {
            console.log(`Ignoring invalid EXTRA_RENDERERS entry: ${location}`);
            continue;
        }

        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            console.log(`Ignoring non-HTTP EXTRA_RENDERERS entry: ${location}`);
            continue;
        }

        const identity = configuredIdentity(location);
        if (renderers.has(identity) || find_renderer_by_location(location)) continue;

        console.log("Adding configured renderer: " + location);
        const renderer = new Renderer(identity, location, allocateRendererIndex(identity), CONFIGURED_STALE_TIMEOUT);
        renderers.set(identity, renderer);
    }
}

function remove_renderer(values) {
    // Note: No devices I have tested with ever seem to produce this notification,
    //       so this function is untested!

    // The byebye notification normally carries a USN but not necessarily a
    // LOCATION, so remove by the device identity rather than the location.
    const identity = rendererIdentity(values);

    const renderer = renderers.get(identity);
    if(!renderer) {
        console.log(`Byebye from unknown renderer: ${identity}`)
        return;
    }

    retire_renderer(identity, renderer);
}

function pruneRenderers() {
    for(const [identity, renderer] of renderers) {
        if (renderer.isStale()) {
            console.log("Removing stale renderer: " + renderer.location);
            retire_renderer(identity, renderer);
        }
    }
}

function start_ssdp_discovery() {
    console.log("Doing SSDP discovery");

    // Look for renderers
    ssdp.search('urn:schemas-upnp-org:device:MediaRenderer:1', 10);
}


// Start the SSDP discovery immediately
start_ssdp_discovery();

// Register renderers that do not advertise over SSDP
add_configured_renderers();

// Periodically do another SSDP discovery.
// This is not strictly necessary -- new devices should NOTIFY and we should catch it.
setInterval(start_ssdp_discovery, DISCOVERY_PERIOD * 1000);

// Listen for SSDP notifications
ssdp.start("urn:schemas-upnp-org:device:MediaRenderer:1");

// Every 60s, prune any stale renderers
setInterval(pruneRenderers, PRUNE_PERIOD * 1000);
