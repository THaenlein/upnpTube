// yt-cast-receiver 2.1.0 does not publish the paired screenId in its DIAL app
// description. YouTube senders poll GET /apps/YouTube and treat the app as
// stopped unless that response carries the screenId they paired with.
//
// DialServer builds its own peer-dial delegate and peer-dial reads
// `app.additionalData`. yt-cast-receiver does not expose the app instance, but
// DialServer imports the same @patrickkfkan/peer-dial default object and looks
// up `Server` at construction time, so wrapping the constructor lets us attach
// additionalData to the app the delegate already returns.
//
// The screenId comes from the per-renderer DataStore (see dataStore.js). This
// must be retested on real hardware: DIAL pairing and sender liveness are what
// this workaround preserves.

import peerDial from '@patrickkfkan/peer-dial';
import { storeForAppPid } from './dataStore.js';

const OriginalServer = peerDial.Server;

class ScreenIdDialServer extends OriginalServer {
    constructor(options) {
        const delegate = options && options.delegate;
        const getApp = delegate && delegate.getApp;

        if (typeof getApp === 'function') {
            options = {
                ...options,
                delegate: {
                    ...delegate,
                    getApp(appName) {
                        const app = getApp.call(this, appName);
                        if (app) {
                            const store = storeForAppPid(app.pid);
                            if (store) {
                                const additionalData = store.additionalData;
                                app.additionalData = additionalData;
                                console.log(`DIAL screenId ${additionalData ? additionalData.screenId : '(none)'}`);
                            }
                        }
                        return app;
                    }
                }
            };
        }

        super(options);
    }
}

if (!OriginalServer.screenIdWrapper) {
    ScreenIdDialServer.screenIdWrapper = true;
    peerDial.Server = ScreenIdDialServer;
}
