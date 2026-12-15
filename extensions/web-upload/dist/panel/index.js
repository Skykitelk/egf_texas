"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const fs_1 = require("fs");
const path_1 = require("path");
const transfer_1 = require("../shared/transfer");
const PACKAGE_NAME = "web-upload";
let view = null;
function request(message, ...args) {
    return Editor.Message.request(PACKAGE_NAME, message, ...args);
}
module.exports = Editor.Panel.define({
    template: (0, fs_1.readFileSync)((0, path_1.join)(__dirname, "../../static/index.html"), "utf8"),
    style: (0, fs_1.readFileSync)((0, path_1.join)(__dirname, "../../static/index.css"), "utf8"),
    $: {
        app: "#app",
    },
    methods: {
        onLog(level, message) {
            view?.appendLog(level, message);
        },
        onProgress(progress) {
            view?.renderProgress(progress);
        },
        onFinished(ok, summary) {
            view?.finish(ok, summary);
        },
        onPreviewFinished(ok, summary) {
            view?.finishPreview(ok, summary);
        },
        onPublishProgress(stage, detail, percent) {
            view?.publishProgress(stage, detail, percent);
        },
        onPublishFinished(ok, summary, partial) {
            view?.finishPublish(ok, summary, partial);
        },
    },
    ready() {
        if (this.$.app) {
            applyPanelStyle(this.$.app);
            view = mount(this.$.app);
        }
    },
    close() {
        view?.persistDirectories();
        void request("cancel-upload");
        view = null;
    },
});
/**
 * 每次打开面板都重新读一遍样式并注入到面板内部。
 * Editor.Panel.define 的 style 只在模块加载时读一次，改完 CSS 得重启编辑器才生效；
 * 这里补一次运行时注入，关掉面板再打开就能看到最新样式。
 * 注入的 style 挂在面板根节点内，无论面板是否运行在 shadow root 里都成立。
 */
function applyPanelStyle(root) {
    try {
        const css = (0, fs_1.readFileSync)((0, path_1.join)(__dirname, "../../static/index.css"), "utf8");
        const host = root.parentElement ?? root;
        let el = host.querySelector('style[data-web-upload-style]');
        if (!el) {
            el = document.createElement("style");
            el.setAttribute("data-web-upload-style", "1");
            host.insertBefore(el, host.firstChild);
        }
        if (el.textContent !== css) {
            el.textContent = css;
        }
    }
    catch {
        /* 读失败就退回 define 里那份，不影响面板可用性 */
    }
}
function mount(root) {
    const previewButton = q(root, "#preview");
    const startButton = q(root, "#start");
    const stopButton = q(root, "#stop");
    const publishButton = q(root, "#publish");
    const resetButton = q(root, "#reset");
    // 模板在模块加载时就固定了，改完 static/index.html 要重启编辑器才生效。
    // 这里把「重置」挪进按钮行最右边，并清掉旧模板里残留的三步标识和它那一行，省一次重启。
    const actionsRow = root.querySelector?.(".actions");
    if (actionsRow && resetButton.parentElement !== actionsRow) {
        actionsRow.appendChild(resetButton);
        root.querySelector(".pipeline")?.remove();
        root.querySelector(".pipeline-row")?.remove();
    }
    const openLibraryButton = q(root, "#openLibrary");
    const importButton = q(root, "#importConfig");
    const newProfileButton = q(root, "#newProfile");
    const libraryBack = q(root, "#libraryBack");
    const editorBack = q(root, "#editorBack");
    const editorSave = q(root, "#editorSave");
    const editorCancel = q(root, "#editorCancel");
    const browseButton = q(root, "#browse");
    const workbench = q(root, "#workbench");
    const libraryView = q(root, "#libraryView");
    const editorView = q(root, "#editorView");
    const editorForm = q(root, "#editorForm");
    const editorTitle = q(root, "#editorTitle");
    const profileList = q(root, "#profileList");
    const libraryNote = q(root, "#libraryNote");
    const editorNote = q(root, "#editorNote");
    const s3Note = q(root, "#s3Note");
    const dirNote = q(root, "#dirNote");
    const queryLiveButton = q(root, "#queryLive");
    const livePath = q(root, "#livePath");
    // 模板在模块加载时就固定了：旧模板里没有这行线上详情，缺了就地补一个，
    // 免得 q() 直接抛、整个面板起不来。
    if (!root.querySelector("#liveOnline")) {
        const created = document.createElement("p");
        created.id = "liveOnline";
        created.className = "live-info live-online";
        const anchor = root.querySelector("#liveInfo");
        anchor?.parentElement?.insertBefore(created, anchor);
    }
    const liveOnline = q(root, "#liveOnline");
    const liveInfo = q(root, "#liveInfo");
    const profileSelect = q(root, "#profileSelect");
    const barFill = q(root, "#barFill");
    const counts = q(root, "#counts");
    const statusLine = q(root, "#statusLine");
    const log = q(root, "#log");
    const clearLogButton = q(root, "#clearLog");
    const toggleSecret = q(root, "#toggleSecret");
    const toggleEditSecret = q(root, "#toggleEditSecret");
    const detailAccessKey = q(root, "#detailAccessKey");
    const detailSecret = q(root, "#detailSecret");
    const detailRegion = q(root, "#detailRegion");
    const detailBucket = q(root, "#detailBucket");
    const detailDistribution = q(root, "#detailDistribution");
    const directoryFields = ["localDir", "previousPrefix", "currentPrefix"];
    const editorFields = ["editName", "editAccessKeyId", "editSecret", "editRegion", "editBucket", "editDistribution"];
    let stickToBottom = true;
    let running = false;
    let busy = false;
    let locked = false;
    let previewReady = false;
    let stage = "idle";
    /** 本次结束是"用户点暂停"还是真失败，决定回到 paused 还是 idle */
    let pausing = false;
    let filling = false;
    let secretVisible = false;
    let profiles = [];
    let activeId = "";
    let currentConfig = emptyConfig();
    let editorId = null;
    let editorDirectories = directoriesOf(emptyConfig());
    log.addEventListener("scroll", () => {
        stickToBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    });
    clearLogButton.addEventListener("click", () => {
        log.replaceChildren();
        stickToBottom = true;
    });
    editorForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void guard(saveEditor);
    });
    toggleSecret.addEventListener("click", () => {
        secretVisible = !secretVisible;
        renderSecret();
    });
    toggleEditSecret.addEventListener("click", () => {
        const input = editorInput("editSecret");
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        toggleEditSecret.textContent = showing ? "显示" : "隐藏";
    });
    openLibraryButton.addEventListener("click", () => {
        libraryNote.textContent = "";
        showLibrary();
    });
    libraryBack.addEventListener("click", () => showWorkbench());
    editorBack.addEventListener("click", () => showLibrary());
    editorCancel.addEventListener("click", () => showLibrary());
    importButton.addEventListener("click", () => void guard(importConfig));
    newProfileButton.addEventListener("click", () => openNewProfile());
    profileSelect.addEventListener("change", () => {
        if (filling || !profileSelect.value || profileSelect.value === activeId) {
            return;
        }
        void guard(async () => {
            await request("save-directories", readDirectory());
            const state = await request("use-profile", profileSelect.value);
            secretVisible = false;
            applyState(state);
            const selected = profiles.find((profile) => profile.id === activeId);
            s3Note.textContent = selected ? `已切换到「${selected.name}」` : "";
        });
    });
    profileList.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof HTMLButtonElement)) {
            return;
        }
        const card = target.closest("[data-id]");
        const id = card?.dataset.id;
        if (!id) {
            return;
        }
        if (target.dataset.action === "edit") {
            void guard(() => openEditor(id));
        }
        if (target.dataset.action === "export") {
            void guard(() => exportProfile(id));
        }
        if (target.dataset.action === "delete") {
            void guard(() => deleteSavedProfile(id));
        }
    });
    for (const id of directoryFields) {
        field(id).addEventListener("input", () => {
            invalidatePreview();
            persistDirectories();
        });
        field(id).addEventListener("change", () => {
            invalidatePreview();
            persistDirectories();
        });
    }
    browseButton.addEventListener("click", () => void browse());
    previewButton.addEventListener("click", () => void preview());
    startButton.addEventListener("click", () => void start(false));
    stopButton.addEventListener("click", () => {
        if (stage === "paused") {
            void start(true);
            return;
        }
        pausing = true;
        void request("cancel-upload");
        stopButton.disabled = true;
        stopButton.textContent = "正在暂停…";
        statusLine.textContent = "正在暂停…";
    });
    publishButton.addEventListener("click", () => void publish());
    queryLiveButton.addEventListener("click", () => void runQueryLive());
    resetButton.addEventListener("click", () => reset());
    void request("load-state").then((state) => {
        applyState(state);
    }).catch((error) => {
        dirNote.textContent = errorText(error);
    });
    // 面板关掉再打开时，主进程里的任务并没有停：把状态接回来，避免误点重跑
    void request("is-uploading")
        .then((state) => {
        if (state.uploading) {
            pausing = false;
            setStage("uploading");
            setRunning(true);
            statusLine.textContent = "检测到正在进行的上传任务，正在接收进度…";
        }
        else if (state.publishing) {
            setStage("publishing");
            setRunning(true);
            statusLine.textContent = "检测到正在进行的发布任务，正在接收进度…";
        }
    })
        .catch(() => {
        // 查询失败按空闲处理，用户点一下按钮就会被主进程挡住
    });
    refreshButtons();
    return {
        appendLog,
        renderProgress,
        finish,
        finishPreview,
        publishProgress,
        finishPublish,
        persistDirectories,
    };
    /**
     * 查询「当前线上」。只读，任何时刻都能点，不占上传/发布的任务句柄——
     * 上传进行中正好可以确认「这次要覆盖的目录现在是什么状态」。
     */
    async function runQueryLive() {
        const config = readConfig();
        const problem = validate(config);
        if (problem) {
            paintLive("is-bad", "", problem);
            return;
        }
        if (!config.distributionId) {
            paintLive("is-bad", "", "请先在配置里填写 CloudFront Distribution ID");
            return;
        }
        queryLiveButton.disabled = true;
        paintLive("", "", "正在查询线上…");
        try {
            const info = await request("query-live", config);
            renderLive(info, config);
        }
        catch (error) {
            paintLive("is-bad", "", `查询失败：${errorText(error)}`);
        }
        finally {
            queryLiveButton.disabled = false;
        }
    }
    function renderLive(info, config) {
        if (!info || info.ok === false) {
            paintLive("is-bad", "", `查询失败：${(info && info.message) || "没有返回结果"}`);
            return;
        }
        const prefix = info.prefix || "";
        // 这些字段说的都是「线上那一版」，单独一行显示；
        // 下面的黄/绿行只说「本地现版本目录和线上是什么关系」，两种信息不混在一行。
        const detail = [];
        if (info.distributionStatus) {
            detail.push(info.distributionStatus);
        }
        detail.push(info.publishVersion ? `批号\u00a0${info.publishVersion}` : "读不到批号");
        if (info.builtAt) {
            detail.push(`${shortTime(info.builtAt)}\u00a0构建`);
        }
        if (info.bundleCount) {
            detail.push(`${info.bundleCount}\u00a0个包`);
        }
        detail.push(info.doneVersion
            ? `完成标记 ${info.doneVersion}（${Number(info.doneFiles || 0).toLocaleString()} 文件）`
            : "无完成标记");
        if (!prefix) {
            paintLive("is-warn", "", info.message || "线上指向 S3 根目录，还没切到任何版本目录");
            paintOnline(`线上版本 根目录 · ${detail.join(" · ")}`);
            return;
        }
        const current = (config.currentPrefix || "").replace(/^\/+|\/+$/g, "");
        let tone = "is-warn";
        let verdict;
        if (info.matchesCurrent) {
            tone = "is-ok";
            verdict = `现版本目录 ${current} 就是线上这一版（已上线）`;
        }
        else if (info.matchesLocalBuild) {
            verdict = `现版本目录 ${current} 批号与本地构建一致（${info.localVersion}），只差切流`;
        }
        else {
            verdict = `现版本目录 ${current || "(未填)"} 还没上线`;
        }
        paintLive(tone, `/${prefix}`, verdict);
        paintOnline(`线上版本 /${prefix} · ${detail.join(" · ")}`);
    }
    function paintLive(tone, path, text) {
        livePath.value = path;
        liveInfo.className = "live-info" + (tone ? " " + tone : "");
        liveInfo.textContent = text;
        // 每次重绘先清空，避免上一次查询的线上详情留着误导
        liveOnline.textContent = "";
    }
    function paintOnline(text) {
        liveOnline.textContent = text;
    }
    /** 把 ISO 时间转成本地「MM-DD HH:mm」，让人一眼能对上手表的日期 */
    function shortTime(iso) {
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) {
            return iso;
        }
        const pad = (value) => String(value).padStart(2, "0");
        // 用非断连字符 + 不断行空格，避免 "12-04 19:45" 被折行拆开
        return `${pad(date.getMonth() + 1)}\u2011${pad(date.getDate())}\u00a0${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    function invalidatePreview() {
        previewReady = false;
        if (stage !== "uploading" && stage !== "publishing") {
            stage = "idle";
        }
        refreshButtons();
    }
    /**
     * 所有按钮的可用状态只在这里推导，别处一律不直接改 disabled。
     * 规则：每个动作只有在"轮到它"时才可点；点了立刻切阶段，阶段一变它就灰掉，
     * 所以同一个动作不可能被连点两次。失败时阶段退回上一步，按钮随之重新点亮。
     */
    function refreshButtons() {
        previewButton.disabled = locked || busy || stage !== "idle";
        startButton.disabled = locked || busy || stage !== "previewed";
        stopButton.disabled = pausing || !(stage === "uploading" || stage === "paused");
        if (!pausing) {
            stopButton.textContent = stage === "paused" ? "继续上传" : "暂停";
        }
        publishButton.disabled = locked || busy || stage !== "uploaded";
        // 只在"有东西可清"的阶段点亮，避免手滑把已上传状态清掉
        resetButton.disabled = locked || busy || !(stage === "previewed" || stage === "paused" || stage === "uploaded");
    }
    function setStage(next) {
        stage = next;
        refreshButtons();
    }
    function persistDirectories() {
        void request("save-directories", readDirectory());
    }
    function emptyConfig() {
        return {
            accessKeyId: "",
            secretAccessKey: "",
            region: "",
            bucket: "",
            distributionId: "",
            localDir: "",
            previousPrefix: "",
            currentPrefix: "",
        };
    }
    function directoriesOf(config) {
        return {
            localDir: config.localDir,
            previousPrefix: config.previousPrefix,
            currentPrefix: config.currentPrefix,
        };
    }
    function field(id) {
        return q(root, `#${id}`);
    }
    function editorInput(id) {
        return q(root, `#${id}`);
    }
    function readDirectory() {
        return {
            localDir: field("localDir").value.trim(),
            previousPrefix: field("previousPrefix").value.trim(),
            currentPrefix: field("currentPrefix").value.trim(),
        };
    }
    function readConfig() {
        return {
            accessKeyId: currentConfig.accessKeyId,
            secretAccessKey: currentConfig.secretAccessKey,
            region: currentConfig.region,
            bucket: currentConfig.bucket,
            distributionId: currentConfig.distributionId,
            ...readDirectory(),
        };
    }
    function writeDirectory(config) {
        field("localDir").value = config.localDir;
        field("previousPrefix").value = config.previousPrefix;
        field("currentPrefix").value = config.currentPrefix;
    }
    function setLocked(next) {
        locked = next;
        previewButton.disabled = next;
        openLibraryButton.disabled = next;
        importButton.disabled = next;
        newProfileButton.disabled = next;
        libraryBack.disabled = next;
        editorBack.disabled = next;
        editorSave.disabled = next;
        editorCancel.disabled = next;
        browseButton.disabled = next;
        profileSelect.disabled = next;
        for (const id of directoryFields) {
            field(id).disabled = next;
        }
        for (const id of editorFields) {
            editorInput(id).disabled = next;
        }
        profileList.querySelectorAll("button").forEach((button) => {
            button.disabled = next;
        });
        refreshButtons();
    }
    function setRunning(next) {
        running = next;
        setLocked(next);
    }
    function applyState(state) {
        currentConfig = state.config;
        profiles = state.profiles;
        activeId = state.activeId;
        writeDirectory(state.config);
        invalidatePreview();
        renderDetails();
        renderSelect();
        renderProfiles();
    }
    function renderSelect() {
        filling = true;
        profileSelect.replaceChildren();
        for (const profile of profiles) {
            const option = document.createElement("option");
            option.value = profile.id;
            option.textContent = profile.name;
            profileSelect.appendChild(option);
        }
        if (profiles.some((profile) => profile.id === activeId)) {
            profileSelect.value = activeId;
        }
        filling = false;
    }
    function renderDetails() {
        detailAccessKey.textContent = currentConfig.accessKeyId || "未设置";
        detailRegion.textContent = currentConfig.region || "未设置";
        detailBucket.textContent = currentConfig.bucket || "未设置";
        detailDistribution.textContent = currentConfig.distributionId || "未设置";
        renderSecret();
    }
    function renderSecret() {
        const secret = currentConfig.secretAccessKey;
        if (!secret) {
            detailSecret.textContent = "未设置";
            toggleSecret.hidden = true;
            return;
        }
        toggleSecret.hidden = false;
        detailSecret.textContent = secretVisible ? secret : "••••••••";
        toggleSecret.textContent = secretVisible ? "隐藏" : "显示";
    }
    function showWorkbench() {
        libraryView.hidden = true;
        editorView.hidden = true;
        workbench.hidden = false;
    }
    function showLibrary() {
        workbench.hidden = true;
        editorView.hidden = true;
        libraryView.hidden = false;
    }
    function showEditor() {
        workbench.hidden = true;
        libraryView.hidden = true;
        editorView.hidden = false;
    }
    function renderProfiles() {
        profileList.replaceChildren();
        for (const profile of profiles) {
            const card = document.createElement("article");
            card.className = profile.id === activeId ? "profile-card active" : "profile-card";
            card.dataset.id = profile.id;
            const text = document.createElement("div");
            const title = document.createElement("h2");
            title.textContent = profile.name;
            if (profile.id === activeId) {
                const badge = document.createElement("span");
                badge.className = "badge";
                badge.textContent = "当前";
                title.append(badge);
            }
            const meta = document.createElement("p");
            meta.className = "profile-meta";
            meta.textContent = [profile.bucket, profile.region, profile.currentPrefix].filter(Boolean).join(" · ");
            const time = document.createElement("p");
            time.className = "profile-time";
            time.textContent = profile.updatedAt ? `更新于 ${formatUpdated(profile.updatedAt)}` : "";
            text.append(title, meta, time);
            const actions = document.createElement("div");
            actions.className = "actions";
            actions.append(actionButton("edit", "编辑"), actionButton("export", "导出"), actionButton("delete", "删除", "danger"));
            card.append(text, actions);
            profileList.append(card);
        }
    }
    function actionButton(action, label, className = "") {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.action = action;
        button.textContent = label;
        if (className) {
            button.className = className;
        }
        return button;
    }
    function formatUpdated(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
            return value;
        }
        return date.toLocaleString("zh-CN", { hour12: false });
    }
    function reportError(message) {
        if (!editorView.hidden) {
            editorNote.textContent = message;
            return;
        }
        if (!libraryView.hidden) {
            libraryNote.textContent = message;
            return;
        }
        dirNote.textContent = message;
    }
    async function guard(work) {
        if (busy || running) {
            return;
        }
        busy = true;
        setLocked(true);
        try {
            await work();
        }
        catch (error) {
            reportError(errorText(error));
        }
        finally {
            busy = false;
            if (!running) {
                setLocked(false);
            }
        }
    }
    function appendLog(level, message) {
        const line = document.createElement("p");
        line.className = level;
        line.textContent = message;
        log.appendChild(line);
        while (log.childElementCount > 4000) {
            log.firstElementChild?.remove();
        }
        if (stickToBottom) {
            log.scrollTop = log.scrollHeight;
        }
    }
    function paintBar(percent, waiting) {
        barFill.className = waiting ? "bar-fill indeterminate" : "bar-fill";
        barFill.style.setProperty("width", `${percent.toFixed(1)}%`, "important");
        if (waiting) {
            barFill.style.removeProperty("transform");
        }
        else {
            barFill.style.setProperty("transform", "none", "important");
        }
        barFill.parentElement?.setAttribute("aria-valuenow", String(Math.round(percent)));
    }
    function renderProgress(progress) {
        const percent = (0, transfer_1.displayedPercent)(progress);
        const waiting = progress.bytesTotal === 0 && progress.phase !== "done";
        paintBar(waiting ? 40 : percent, waiting);
        counts.textContent = waiting ? phaseLabel(progress.phase) : `${percent.toFixed(0)}%`;
        statusLine.textContent = (0, transfer_1.formatProgressText)(progress);
    }
    function phaseLabel(phase) {
        if (phase === "scan") {
            return "扫描本地";
        }
        if (phase === "list") {
            return "读取前版本";
        }
        if (phase === "transfer") {
            return "处理中";
        }
        return "完成";
    }
    function finish(ok, summary) {
        // 先记下"这次结束是不是用户主动暂停"，后面 pausing 会被清掉
        const wasPausing = !ok && pausing;
        setRunning(false);
        if (ok) {
            previewReady = false;
            pausing = false;
            setStage("uploaded");
        }
        else if (wasPausing) {
            // 用户主动暂停：已经传上去的文件都留着，继续时会自动跳过
            pausing = false;
            setStage("paused");
        }
        else {
            // 真失败：回到"已预检"，可以直接重试，不用重跑预检
            pausing = false;
            setStage(previewReady ? "previewed" : "idle");
        }
        barFill.className = ok ? "bar-fill ok" : wasPausing ? "bar-fill" : "bar-fill bad";
        barFill.style.setProperty("width", "100%", "important");
        barFill.style.setProperty("transform", "none", "important");
        statusLine.textContent = summary;
        counts.textContent = ok ? "上传完成，可以发布" : wasPausing ? "已暂停，可继续" : "未完成，可重试";
    }
    function publishProgress(_stage, detail, percent) {
        paintBar(percent, false);
        counts.textContent = `${percent.toFixed(0)}%`;
        statusLine.textContent = detail;
    }
    function finishPublish(ok, summary, partial) {
        setRunning(false);
        barFill.className = ok ? (partial ? "bar-fill warn" : "bar-fill ok") : "bar-fill bad";
        barFill.style.setProperty("width", "100%", "important");
        barFill.style.setProperty("transform", "none", "important");
        statusLine.textContent = summary;
        if (ok && partial) {
            // 切换和部署都成了，只有入口缓存没刷：这一版对没缓存的访客已经生效，
            // 对拿着旧 index.html 的玩家未必。所以不算发布完成 ——
            // 留在「已上传」态（发布按钮仍然可点），也绝不推进前版本目录。
            // 再点一次「发布」是幂等的：会跳过切换，只重跑失效。
            setStage("uploaded");
            counts.textContent = "已切换，缓存未刷新";
            dirNote.textContent =
                "分发已切到新目录，但入口缓存没刷成功。再点一次「发布」可补失效，不会重复切换；补成功后再改目录。";
            return;
        }
        if (ok) {
            // 这一版发完，整条流程结束：直接回到待预检，和初始状态一模一样
            previewReady = false;
            setStage("idle");
            counts.textContent = "已发布";
            const dir = readDirectory();
            dirNote.textContent = dir.currentPrefix
                ? `发布完成。下一版把「现版本目录」改成新目录，「前版本目录」填 ${dir.currentPrefix}。`
                : "发布完成，可以重新预检发下一版。";
            void request("save-directories", readDirectory()).catch(() => {
                // 保存失败不影响发布结果
            });
        }
        else {
            // 发布没走完（比如等部署超时）：保留"已上传"态，允许直接重试
            setStage("uploaded");
            counts.textContent = "发布未完成";
        }
    }
    function finishPreview(ok, summary) {
        setRunning(false);
        previewReady = ok;
        setStage(ok ? "previewed" : "idle");
        barFill.className = ok ? "bar-fill ok" : "bar-fill bad";
        barFill.style.setProperty("width", "100%", "important");
        barFill.style.setProperty("transform", "none", "important");
        counts.textContent = ok ? "预检测完成" : "预检测未通过";
        statusLine.textContent = summary;
        dirNote.textContent = ok ? "预检测已完成，可以开始上传" : summary;
    }
    function errorText(error) {
        return error instanceof Error ? error.message : String(error);
    }
    function validate(config) {
        if (!config.accessKeyId || !config.secretAccessKey) {
            return "当前配置缺少访问密钥，请在配置管理中编辑";
        }
        if (!config.region || !config.bucket) {
            return "当前配置缺少 region 或 bucket，请在配置管理中编辑";
        }
        if (!config.localDir) {
            return "请选择本地目录";
        }
        if (!config.currentPrefix) {
            return "请填写现版本目录";
        }
        return null;
    }
    function readEditorConfig() {
        return {
            accessKeyId: editorInput("editAccessKeyId").value.trim(),
            secretAccessKey: editorInput("editSecret").value.trim(),
            region: editorInput("editRegion").value.trim(),
            bucket: editorInput("editBucket").value.trim(),
            distributionId: editorInput("editDistribution").value.trim(),
            ...editorDirectories,
        };
    }
    function fillEditor(name, config) {
        editorInput("editName").value = name;
        editorInput("editAccessKeyId").value = config.accessKeyId;
        editorInput("editSecret").value = config.secretAccessKey;
        editorInput("editSecret").type = "password";
        toggleEditSecret.textContent = "显示";
        editorInput("editRegion").value = config.region;
        editorInput("editBucket").value = config.bucket;
        editorInput("editDistribution").value = config.distributionId;
        editorNote.textContent = "";
    }
    function openNewProfile() {
        editorId = null;
        editorDirectories = readDirectory();
        editorTitle.textContent = "新建配置";
        fillEditor("", emptyConfig());
        showEditor();
    }
    async function openEditor(id) {
        const loaded = await request("load-profile", id);
        editorId = id;
        editorDirectories = directoriesOf(loaded.config);
        editorTitle.textContent = "编辑配置";
        fillEditor(loaded.name, loaded.config);
        showEditor();
    }
    async function saveEditor() {
        const name = editorInput("editName").value.trim();
        if (!name) {
            editorNote.textContent = "请填写配置名称";
            return;
        }
        const config = readEditorConfig();
        if (!config.accessKeyId || !config.secretAccessKey || !config.region || !config.bucket) {
            editorNote.textContent = "请填写访问密钥、region 和 bucket";
            return;
        }
        const state = editorId
            ? await request("replace-profile", editorId, name, config)
            : await request("create-profile", name, config);
        secretVisible = false;
        applyState(state);
        libraryNote.textContent = editorId ? `已保存「${name}」` : `已新建「${name}」`;
        showLibrary();
    }
    async function importConfig() {
        const result = await request("import-config");
        if (result.canceled || !result.state) {
            return;
        }
        secretVisible = false;
        applyState(result.state);
        const selected = profiles.find((profile) => profile.id === activeId);
        libraryNote.textContent = selected ? `已从外部导入：「${selected.name}」` : "已导入";
        showLibrary();
    }
    async function deleteSavedProfile(id) {
        const profile = profiles.find((item) => item.id === id);
        const name = profile?.name ?? "这份配置";
        if (!window.confirm(`删除「${name}」？删除后不能恢复。`)) {
            return;
        }
        const state = await request("delete-profile", id);
        secretVisible = false;
        applyState(state);
        libraryNote.textContent = `已删除「${name}」`;
    }
    async function exportProfile(id) {
        const result = await request("export-profile", id);
        if (result.canceled || !result.path) {
            return;
        }
        libraryNote.textContent = `已导出：${result.path}（文件含密钥）`;
    }
    async function browse() {
        const result = await request("choose-directory", field("localDir").value.trim());
        if (result.path) {
            field("localDir").value = result.path;
            dirNote.textContent = "已选择本地目录";
            invalidatePreview();
            persistDirectories();
        }
    }
    async function preview() {
        if (stage !== "idle") {
            // 按钮本来就灰着；这里再兜一层，防止键盘快捷键或自动化重复触发
            return;
        }
        const config = readConfig();
        const problem = validate(config);
        if (problem) {
            dirNote.textContent = problem;
            return;
        }
        dirNote.textContent = "";
        s3Note.textContent = "";
        invalidatePreview();
        log.replaceChildren();
        paintBar(40, true);
        statusLine.textContent = "正在预检…";
        counts.textContent = "预检中";
        setStage("previewing");
        setRunning(true);
        try {
            const result = await request("preview-upload", config);
            if (!result.started) {
                // 失败才退回待预检，按钮重新点亮
                setRunning(false);
                setStage("idle");
                dirNote.textContent = result.message;
                statusLine.textContent = result.message;
            }
        }
        catch (error) {
            setRunning(false);
            setStage("idle");
            dirNote.textContent = errorText(error);
        }
    }
    /** 重置：只清面板状态，不碰 S3、不碰 CloudFront —— 已传的文件还在，重来会全部 skip */
    function reset() {
        const allowed = stage === "previewed" || stage === "paused" || stage === "uploaded";
        if (!allowed) {
            return;
        }
        previewReady = false;
        pausing = false;
        setRunning(false);
        barFill.className = "bar-fill";
        paintBar(0, false);
        counts.textContent = "等待开始";
        dirNote.textContent = "";
        s3Note.textContent = "";
        log.replaceChildren();
        setStage("idle");
        statusLine.textContent = "已重置，可以重新预检";
    }
    async function start(resume) {
        // 首次上传必须预检过；继续上传不受这条约束 —— 面板重开后 previewReady
        // 一定是 false，但主进程里那一版确实传了一半，得能接着传。
        if (!resume && !previewReady) {
            dirNote.textContent = "请先完成预检测";
            return;
        }
        const config = readConfig();
        const problem = validate(config);
        if (problem) {
            dirNote.textContent = problem;
            return;
        }
        const fallback = resume ? "paused" : "previewed";
        dirNote.textContent = "";
        s3Note.textContent = "";
        if (!resume) {
            // 继续上传时保留日志，方便看到上次停在哪
            log.replaceChildren();
        }
        paintBar(0, false);
        statusLine.textContent = resume ? "正在继续上传…" : "正在启动…";
        counts.textContent = resume ? "继续上传" : "准备中";
        setStage("uploading");
        setRunning(true);
        try {
            const result = await request("start-upload", config, {
                resume,
            });
            if (!result.started) {
                setRunning(false);
                setStage(fallback);
                dirNote.textContent = result.message;
                statusLine.textContent = result.message;
            }
        }
        catch (error) {
            setRunning(false);
            setStage(fallback);
            dirNote.textContent = errorText(error);
        }
    }
    async function publish() {
        if (stage !== "uploaded") {
            dirNote.textContent = "先把这一版传完才能发布";
            return;
        }
        const config = readConfig();
        const problem = validate(config);
        if (problem) {
            dirNote.textContent = problem;
            return;
        }
        if (!config.distributionId) {
            dirNote.textContent = "请先在配置里填写 CloudFront Distribution ID";
            return;
        }
        if (config.previousPrefix === config.currentPrefix) {
            dirNote.textContent = "前版本与现版本目录相同，请先改现版本目录";
            return;
        }
        dirNote.textContent = "";
        s3Note.textContent = "";
        statusLine.textContent = "正在发布…";
        counts.textContent = "发布";
        barFill.className = "bar-fill";
        paintBar(2, false);
        setStage("publishing");
        setRunning(true);
        try {
            const result = await request("publish", config);
            if (!result.started) {
                setRunning(false);
                setStage("uploaded");
                dirNote.textContent = result.message;
                statusLine.textContent = result.message;
            }
        }
        catch (error) {
            setRunning(false);
            setStage("uploaded");
            dirNote.textContent = errorText(error);
        }
    }
}
function q(root, selector) {
    const found = root.querySelector(selector);
    if (!found) {
        throw new Error(`缺少界面元素 ${selector}`);
    }
    return found;
}
