import { EventEmitter, setMaxListeners } from "node:events";

EventEmitter.defaultMaxListeners = 0;

const addEventListener = EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener = function (this: EventTarget, type, listener, options) {
    if (type === "abort") {
        setMaxListeners(0, this);
    }
    return addEventListener.call(this, type, listener, options);
};

const NativeAbortController = globalThis.AbortController;

class QuietAbortController extends NativeAbortController {
    constructor() {
        super();
        setMaxListeners(0, this.signal);
    }
}

globalThis.AbortController = QuietAbortController;
