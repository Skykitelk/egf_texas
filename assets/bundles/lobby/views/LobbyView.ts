import { BaseView, ViewInitConfig, ViewShowConfig } from "db://assets/scripts/components/BaseView";

export class LobbyView extends BaseView<"LobbyView"> {

    onInit(config?: ViewInitConfig<"LobbyView">) {
        super.onInit(config);
    }

    onShow(config?: ViewShowConfig<"LobbyView">) {
        super.onShow(config);
    }

    onHide() {
        super.onHide();
    }

    onDestroy(destroyRes?: boolean): void {
        super.onDestroy(destroyRes);
    }
};
