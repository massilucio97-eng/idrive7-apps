'use strict';
/**
 * hub_mgu.js - what an app inside Car Hub gets for require('./kit/mgu') (hub.js maps it): its run(app) hands the app
 * to the hub, which starts it with a context of its own; log, Settings and SPEC are the hub's (mgu.js).
 */
const mgu = require('./mgu');
const hub = require('./hub');

module.exports = {
    run: (impl) => { hub.take(impl); return Promise.resolve(); },
    log: mgu.log, Settings: mgu.Settings, SPEC: mgu.SPEC,
};
