export const READING_LABELS = {
  reviewHeading: "Suggested change",
  reviewSourceLabel: "Assistant proposal",
  reviewApply: "Apply",
  reviewReject: "Reject",
  reviewApplying: "Applying...",
  valueOn: "On",
  valueOff: "Off",
  arrow: "->",
  statusIdle: "idle",
  statusPending: "pending",
  statusApplied: "applied",
  statusRejected: "rejected",
  statusSuperseded: "superseded",
  statusExpired: "expired",
  statusFailed: "failed",
  statusNoop: "noop",
  driverGroupLabel: "Reading experiment controls",
  driverGenerate: "Generate proposal",
  driverPushCard: "Push persistent card",
  driverOpenConfirm: "Open nested confirm",
  driverRemountDialog: "Remount dialog while open",
  driverCardTitle: "Session reading notice",
  driverCardBody: "Background reading reminder stays below modal dialogs.",
  driverConfirmTitle: "Confirm test action",
  driverConfirmMessage:
    "Confirm incrementing the local experiment counter only.",
  driverConfirmAccept: "Confirm count",
  driverConfirmCancel: "Cancel",
  saveFailedTitle: "Could not save setting",
  saveFailedDetail: "Failed to persist ui.expandTurnUpdates",
} as const;

// Experimental zh-CN localization keeps production locale JSON files untouched;
// move into src/i18n/locales/*.json before promoting Step 1 to main.
const ZH_REVIEW_LABELS = {
  reviewHeading: "建议修改", // i18n-allow
  reviewSourceLabel: "助手提议", // i18n-allow
  reviewApply: "应用", // i18n-allow
  reviewReject: "拒绝", // i18n-allow
  reviewApplying: "应用中...", // i18n-allow
  valueOn: "开启", // i18n-allow
  valueOff: "关闭", // i18n-allow
  arrow: "->",
  saveFailedTitle: "无法保存设置", // i18n-allow
  saveFailedDetail: "无法保存 ui.expandTurnUpdates", // i18n-allow
} as const;

export function getReadingLabels(locale?: string) {
  if (locale?.toLowerCase().startsWith("zh")) {
    return {
      ...READING_LABELS,
      ...ZH_REVIEW_LABELS,
    };
  }
  return READING_LABELS;
}

const SAFE_ERROR_CODES = new Set([
  "revision_conflict",
  "quota_exceeded",
  "not_hydrated",
  "post_write_mismatch",
  "persistence_failed",
]);

/** Maps error enums to fixed, sanitized copy — never exposes raw error.message. */
export function formatSafeErrorDetail(
  errorCode: string,
  locale?: string,
): string {
  const safeCode = SAFE_ERROR_CODES.has(errorCode)
    ? errorCode
    : "persistence_failed";
  const labels = getReadingLabels(locale);
  return `${labels.saveFailedDetail} (${safeCode})`;
}
