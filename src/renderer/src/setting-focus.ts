/**
 * A button elsewhere that opens Settings at one field ("Change usage cap" on the
 * Board's hold banner) leaves the field's `data-setting` name here; the section
 * that renders the field takes it once mounted, scrolls to it and lights it up
 * for a moment. Read once and removed, so a later plain open of Settings does
 * not jump.
 */
export const SETTING_FOCUS_KEY = "prd:setting-focus:v1";

/** How long the field stays lit — `.setting-focus` in styles.css runs a finite animation within it. */
const LIT_MS = 3000;

/** No cleanup on purpose: React's dev double-run of an effect would take the light off at once, and the key is already gone for its second run. */
export function takeSettingFocus(): void {
  const name = localStorage.getItem(SETTING_FOCUS_KEY);
  if (!name) return;
  localStorage.removeItem(SETTING_FOCUS_KEY);
  const el = document.querySelector<HTMLElement>(`[data-setting="${CSS.escape(name)}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.classList.add("setting-focus");
  el.querySelector<HTMLElement>("input:not([disabled])")?.focus({ preventScroll: true });
  window.setTimeout(() => el.classList.remove("setting-focus"), LIT_MS);
}
