import { BaseView, ViewInitConfig, ViewShowConfig } from "../components/BaseView";

export class LoginView extends BaseView<"LoginView"> {

    onInit(config?: ViewInitConfig<"LoginView">) {
        super.onInit(config);
    }

    onShow(config?: ViewShowConfig<"LoginView">) {
        super.onShow(config);
        config.onShowData.playerName;
    }

    onHide() {
        super.onHide();
    }

    onDestroy(destroyRes?: boolean): void {
        super.onDestroy(destroyRes);
    }
};
