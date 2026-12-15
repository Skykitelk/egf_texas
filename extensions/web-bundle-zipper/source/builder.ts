import { IBuildTaskOption } from '../@types/packages/builder/@types/public/options';
import { MD5_REQUIRED_MESSAGE, isMd5CacheEnabled } from './md5Check';

declare const Editor: {
    Dialog: {
        error(message: string, options?: { title?: string }): Promise<unknown>;
    };
};

export function load() {
    console.log('web-bundle-zipper load');
}

export function unload() {
    console.log('web-bundle-zipper unload');
}

export const configs = {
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
                func(val: string) {
                    return !!(val && val.length);
                },
            },
            requireMd5Cache: {
                message: 'i18n:web_bundle_zipper.md5Required_msg',
                async func(val: boolean, options: IBuildTaskOption) {
                    if (!val) {
                        return true;
                    }
                    if (isMd5CacheEnabled(options)) {
                        return true;
                    }
                    try {
                        await Editor.Dialog.error(MD5_REQUIRED_MESSAGE, { title: 'H5 Bundle Zipper' });
                    } catch {
                        // 忽略对话框异常，仍通过返回值阻止勾选
                    }
                    return false;
                },
            },
        },
    },
};
