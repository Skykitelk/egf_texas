import { LayerType } from "./LayerConfig";
import { m } from "../modules/ModuleMgr";

declare global {
    /**
     * 界面 Key 映射
     */
    interface IViewKeyMap {
        LoginView: "LoginView";
        LobbyView: "LobbyView";
    }
    /**
     * 初始化数据映射
     */
    interface IViewInitDataMap {
        LoginView: { playerName: string };
        LobbyView: { playerName: string };
    }
    /**
     * 显示数据映射
     */
    interface IViewShowDataMap {
        LoginView: { playerName: string };
        LobbyView: { playerName: string };
    }
    /**
     * 更新数据映射
     */
    interface IViewUpdateDataMap {
        LoginView: { playerName: string };
        LobbyView: { playerName: string };
    }
    /**
     * 界面配置项
     * @interface IViewConfig
     * @property {keyof IViewKeyMap} name - 界面类型（与 IViewKeyMap 键一致）
     * @property {string} path - 相对于 bundle 的 prefab 路径，不带扩展名
     * @property {string} bundle - prefab 所在 bundle
     * @property {LayerType} layer - 挂载层级
     */
    interface IViewConfig {
        name: keyof IViewKeyMap;
        path: string;
        bundle: string;
        layer: LayerType;
    }
};

/**
 * 全量界面配置
 * 各 bundle 的 registerXxxViews() 从此读取并校验后 regist。
 */
export const ViewConfigMap: Record<keyof IViewKeyMap, IViewConfig> = {
    LoginView: {
        name: "LoginView",
        path: "login/LoginView",
        bundle: "resources",
        layer: LayerType.UI,
    },
    LobbyView: {
        name: "LobbyView",
        path: "lobby/LobbyView",
        bundle: "lobby",
        layer: LayerType.UI,
    },
};

/**
 * 按 key 读取 View 配置
 * @param key - 界面类型（与 IViewKeyMap 键一致）
 * @returns 界面配置项
 */
export function getViewConfig(key: keyof IViewKeyMap): IViewConfig {
    if (!key || !(key in ViewConfigMap)) {
        m.logMgr?.error(`[${key}] 未找到视图配置`);
        return null;
    };
    return ViewConfigMap[key];
};

export {};
