// Per-renderer persistent store for yt-cast-receiver.
//
// Upstream's DefaultDataStore keeps one node-persist directory for the whole
// process, so every cast receiver on this host would share the same app.pid,
// screenId and settings. Namespace the store by renderer so two receivers do
// not merge their screen identities.
//
// The store also remembers the screenId that yt-cast-receiver saves under
// mdxContext.<theme>. yt-cast-receiver 2.1.0 does not expose that value to the
// DIAL response, and peer-dial needs it synchronously, so the DIAL wrapper in
// dial.js reads it from here.
//
// The per-renderer directory pattern is adapted from the GPL-3.0-only
// tube2upnp fork (src/dataStore.js).

import path from 'node:path';
import storage from 'node-persist';
import { DataStore } from 'yt-cast-receiver';

// app.pid -> RendererDataStore, populated when the receiver stores or reads its
// pid. The DIAL wrapper only has the app object, whose public pid lets it find
// the matching store.
const storesByPid = new Map();

const MDX_PREFIX = 'mdxContext.';

// The renderer ID comes from the network (an SSDP UDN or a configured URL), so
// "." and ".." must not become path components.
function directoryFor(baseDir, rendererId) {
    const name = String(rendererId).replace(/[^A-Za-z0-9_.-]/g, '_');
    return path.resolve(baseDir, /^\.*$/.test(name) ? `_${name}` : name);
}

export class RendererDataStore extends DataStore {
    #ready;
    #store;
    #screenIds = new Map();
    #activeTheme = 'cl';

    constructor(baseDir, rendererId) {
        super();
        this.directory = directoryFor(baseDir, rendererId);
        this.#store = storage.create({ dir: this.directory });
        this.#ready = this.#store.init();
    }

    #remember(key, value) {
        if (key === 'app.pid' && typeof value === 'string' && value) {
            storesByPid.set(value, this);
        } else if (key.startsWith(MDX_PREFIX) && value && typeof value.screenId === 'string') {
            this.#screenIds.set(key.slice(MDX_PREFIX.length), value.screenId);
        }
    }

    async set(key, value) {
        // Track synchronously: Session.begin() does not await this write before
        // DIAL starts, and the screenId is needed by the first DIAL request.
        this.#remember(key, value);
        try {
            await this.#ready;
            await this.#store.setItem(key, value);
        } catch (err) {
            this.logger?.error(`DataStore set '${key}' failed:`, err);
        }
    }

    async get(key) {
        try {
            await this.#ready;
            const value = (await this.#store.getItem(key)) ?? null;
            this.#remember(key, value);
            return value;
        } catch (err) {
            this.logger?.error(`DataStore get '${key}' failed:`, err);
            return null;
        }
    }

    /** The sender theme ('cl' for YouTube, 'm' for YouTube Music). */
    setActiveTheme(theme) {
        if (theme) this.#activeTheme = theme;
    }

    /** The value peer-dial renders as DIAL additionalData. */
    get additionalData() {
        const screenId = this.#screenIds.get(this.#activeTheme)
            ?? this.#screenIds.get('cl')
            ?? this.#screenIds.values().next().value;
        return screenId ? { screenId } : undefined;
    }
}

export function storeForAppPid(pid) {
    return pid ? storesByPid.get(pid) : undefined;
}
