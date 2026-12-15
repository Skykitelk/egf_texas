"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const node_events_1 = require("node:events");
node_events_1.EventEmitter.defaultMaxListeners = 0;
const addEventListener = EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type === "abort") {
        (0, node_events_1.setMaxListeners)(0, this);
    }
    return addEventListener.call(this, type, listener, options);
};
const NativeAbortController = globalThis.AbortController;
class QuietAbortController extends NativeAbortController {
    constructor() {
        super();
        (0, node_events_1.setMaxListeners)(0, this.signal);
    }
}
globalThis.AbortController = QuietAbortController;
