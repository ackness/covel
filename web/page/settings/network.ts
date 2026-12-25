import type { NetworkView } from "../../messages.ts";
import { el } from "../dom.ts";
import { post, state, t } from "../start.ts";

const field = (label: string, control: HTMLElement, extra = "") =>
  el("label", { className: extra ? `param-field ${extra}` : "param-field" }, el("small", { textContent: label }), control);

export function createNetworkSection(): HTMLElement {
  const section = el("section", { className: "settings-section" }, el("h3", { textContent: t("network") }));
  const current = (): NetworkView => state.info.network;

  if (!state.info.canEditModels) {
    const info = current();
    const label = info.proxyUrl || (info.effectiveSource === "env" && info.envProxy ? `${t("proxy_env_active")}: ${info.envProxy}` : "-");
    section.append(el("div", { className: "readonly-item" }, el("small", { textContent: t("proxy_url") }), el("strong", { textContent: label })));
    return section;
  }

  const urlInput = el("input", {
    type: "text",
    value: current().proxyUrl,
    placeholder: t("proxy_url_hint"),
    ariaLabel: t("proxy_url"),
  });
  const noProxyInput = el("input", {
    type: "text",
    value: current().noProxy.join(", "),
    placeholder: t("proxy_no_proxy_hint"),
    ariaLabel: t("proxy_no_proxy"),
  });
  const useEnvCheck = el("input", { type: "checkbox", checked: current().useEnv, ariaLabel: t("proxy_use_env") });
  const userInput = el("input", { type: "text", autocomplete: "off", ariaLabel: t("proxy_username") });
  const passInput = el("input", { type: "password", autocomplete: "new-password", ariaLabel: t("proxy_password") });
  const clearAuthCheck = el("input", { type: "checkbox", checked: false, ariaLabel: t("proxy_clear_auth") });
  const clearAuthWrap = el("label", { className: "option param-wide" }, el("small", { textContent: t("proxy_clear_auth") }), clearAuthCheck);
  const authNote = el("small", { className: "models-status" });
  const envNote = el("small", { className: "models-status" });
  const warnNote = el("small", { className: "models-status problem" });
  const statusMsg = el("small", { className: "models-status", ariaLive: "polite" });

  const saveBtn = el("button", { type: "button", className: "primary", textContent: t("save_proxy") });
  const clearBtn = el("button", { type: "button", textContent: t("clear_proxy") });

  const syncView = () => {
    const net = current();
    urlInput.value = net.proxyUrl;
    noProxyInput.value = net.noProxy.join(", ");
    useEnvCheck.checked = net.useEnv;
    userInput.value = "";
    passInput.value = "";
    clearAuthCheck.checked = false;
    authNote.textContent = net.hasAuth ? t("proxy_auth_saved") : "";
    authNote.hidden = !net.hasAuth;
    clearAuthWrap.hidden = !net.hasAuth;
    envNote.textContent = net.effectiveSource === "env" && net.envProxy ? `${t("proxy_env_active")}: ${net.envProxy}` : "";
    envNote.hidden = !envNote.textContent;
    warnNote.textContent = net.envWarning ?? "";
    warnNote.hidden = !net.envWarning;
    clearBtn.hidden = !net.proxyUrl && net.noProxy.length === 0 && net.useEnv && !net.hasAuth && !net.envWarning;
  };

  async function submit(payload: {
    proxyUrl: string;
    noProxy: string[];
    useEnv: boolean;
    username?: string;
    password?: string;
    clearAuth: boolean;
  }): Promise<void> {
    saveBtn.disabled = true;
    clearBtn.disabled = true;
    statusMsg.className = "models-status";
    statusMsg.textContent = "";
    const res = await post<{ ok: true; network: NetworkView }>("/network", payload);
    saveBtn.disabled = false;
    clearBtn.disabled = false;
    if ("ok" in res && res.ok) {
      state.info.network = res.network;
      syncView();
      statusMsg.textContent = t("saved");
    } else {
      statusMsg.className = "models-status problem";
      statusMsg.textContent = res.error.message || t(res.error.code);
    }
  }

  saveBtn.onclick = () => {
    const noProxy = noProxyInput.value.split(",").map((item) => item.trim()).filter(Boolean);
    void submit({
      proxyUrl: urlInput.value.trim(),
      noProxy,
      useEnv: useEnvCheck.checked,
      ...(userInput.value.trim() ? { username: userInput.value.trim() } : {}),
      ...(passInput.value ? { password: passInput.value } : {}),
      clearAuth: clearAuthCheck.checked,
    });
  };
  clearBtn.onclick = () => void submit({ proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true });

  const authDetails = el(
    "details",
    { className: "model-extra" },
    el("summary", { textContent: t("proxy_auth") }),
    el(
      "div",
      { className: "param-grid" },
      field(t("proxy_username"), userInput),
      field(t("proxy_password"), passInput),
      clearAuthWrap,
    ),
    authNote,
  );

  syncView();
  section.append(
    el("small", { className: "models-status", textContent: t("network_hint") }),
    envNote,
    warnNote,
    el(
      "div",
      { className: "provider-card" },
      el(
        "div",
        { className: "param-grid" },
        field(t("proxy_url"), urlInput, "param-wide"),
        field(t("proxy_no_proxy"), noProxyInput, "param-wide"),
      ),
      el("label", { className: "option" }, el("small", { textContent: t("proxy_use_env") }), useEnvCheck),
      authDetails,
    ),
    el("div", { className: "save-actions" }, clearBtn, saveBtn),
    statusMsg,
  );
  return section;
}
