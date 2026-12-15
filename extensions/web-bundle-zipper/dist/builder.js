"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.configs = void 0;
exports.load = load;
exports.unload = unload;
const md5Check_1 = require("./md5Check");
function load() {
    console.log('web-bundle-zipper load');
}
function unload() {
    console.log('web-bundle-zipper unload');
}
exports.configs = {
    'web-mobile': {
        hooks: './hooks',
        panel: './panel',
        options: {
            ableExtension: {
                label: 'i18n:web_bundle_zipper.options.ableExtension',
                render: {
                    ui: 'ui-checkbox',
                },
                default: false,
                verifyRules: ['requireMd5Cache'],
            },
            appName: {
                label: 'i18n:web_bundle_zipper.options.appName',
                render: {
                    ui: 'ui-input',
                    attributes: {
                        placeholder: 'AppFullName',
                    },
                },
                default: 'AppFullName',
                verifyRules: ['require'],
            },
            appShortName: {
                label: 'i18n:web_bundle_zipper.options.appShortName',
                render: {
                    ui: 'ui-input',
                    attributes: {
                        placeholder: 'ShortName',
                    },
                },
                default: 'ShortName',
                verifyRules: ['require'],
            },
            initBundles: {
                label: 'i18n:web_bundle_zipper.options.initBundles',
                render: {
                    ui: 'ui-input',
                    attributes: {
                        placeholder: 'main,internal',
                    },
                },
                default: 'main,internal',
                verifyRules: ['require'],
            },
            cdnAddress: {
                label: 'i18n:web_bundle_zipper.options.cdnAddress',
                render: {
                    ui: 'ui-input',
                    attributes: {
                        placeholder: 'https://cdn.example.com',
                    },
                },
                verifyRules: ['http'],
            },
        },
        verifyRuleMap: {
            require: {
                message: 'i18n:web_bundle_zipper.empty_msg',
                func(val) {
                    return !!(val && val.length);
                },
            },
            requireMd5Cache: {
                message: 'i18n:web_bundle_zipper.md5Required_msg',
                func(val, options) {
                    return __awaiter(this, void 0, void 0, function* () {
                        if (!val) {
                            return true;
                        }
                        if ((0, md5Check_1.isMd5CacheEnabled)(options)) {
                            return true;
                        }
                        try {
                            yield Editor.Dialog.error(md5Check_1.MD5_REQUIRED_MESSAGE, { title: 'H5 Bundle Zipper' });
                        }
                        catch (_a) {
                            // 忽略对话框异常，仍通过返回值阻止勾选
                        }
                        return false;
                    });
                },
            },
        },
    },
};
