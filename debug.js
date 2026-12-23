const pre = document.getElementById("log");
const toggle = document.getElementById("toggle");
const copy = document.getElementById("copy");
const clear = document.getElementById("clear");
const status = document.getElementById("status");
let recording = false;

function line(entry) {
  const { t, src, event, ...rest } = entry;
  const d = new Date(t);
  const time = d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
  const details = Object.entries(rest)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
    .join(" ");
  return `${time}  ${src.padEnd(8)} ${event.padEnd(12)} ${details}`;
}

function render(data) {
  recording = data.debug;
  toggle.textContent = recording ? "Stop recording" : "Start recording";
  status.textContent = `${recording ? "Recording" : "Not recording"} · ${data.debugLog.length} entries`;
  const header = `Amplify ${chrome.runtime.getManifest().version} · ${navigator.userAgent}`;
  pre.textContent = [header, ...data.debugLog.map(line)].join("\n");
}

function load() {
  chrome.storage.local.get({ debug: false, debugLog: [] }, render);
}

toggle.addEventListener("click", () => chrome.runtime.sendMessage({ action: "setDebug", on: !recording }, load));
clear.addEventListener("click", () => chrome.runtime.sendMessage({ action: "clearLog" }, load));
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(pre.textContent);
    copy.textContent = "Copied";
  } catch {
    copy.textContent = "Copy failed: select the text";
  }
  setTimeout(() => { copy.textContent = "Copy"; }, 1500);
});
chrome.storage.onChanged.addListener(load);
load();
