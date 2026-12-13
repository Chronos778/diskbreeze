import { useEffect, useMemo, useRef, useState } from "react";
import {
  Badge, Body1, Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface,
  DialogTitle, Dropdown, FluentProvider, LargeTitle, MessageBar, MessageBarActions, MessageBarBody, Option,
  ProgressBar, SearchBox, Spinner, Subtitle2, Tab, TabList, Text,
} from "@fluentui/react-components";
import {
  ArrowDownload20Regular, ArrowSync20Regular, CheckmarkCircle20Filled, ChevronDown20Regular, Copy20Regular,
  DismissCircle20Filled, ChevronUp20Regular, FolderOpen16Regular, History20Regular, Open16Regular,
} from "@fluentui/react-icons";
import { toPng } from "html-to-image";
import { APP_NAME, freedBytes, Poster, type CleanedRow } from "./Poster";
import {
  appVersion, checkForUpdate, clean, emptyRecycleBin, fmt, fmtGB, fmtParts, getHistory, historyReport, inTauri, installUpdate, listDrives,
  openHistoryFolder, openTarget, reveal, savePoster, scan, scanReport, shortNotes,
} from "./api";
import { darkTheme, lightTheme } from "./theme";
import { TitleBar } from "./TitleBar";
import type { CleanProgress, CleanReport, DriveInfo, Finding, HistoryEntry, ScanProgress, ScanResult, Selection, Tier, UpdateInfo } from "./types";

const AUTO_UPDATE_KEY = "diskbreeze.autoUpdate";
const storeBuild = import.meta.env.VITE_DISKBREEZE_STORE === "1";
const autoUpdateOn = () => {
  try { return localStorage.getItem(AUTO_UPDATE_KEY) !== "off"; } catch { return true; }
};

type Phase = "idle" | "scanning" | "results" | "confirm" | "cleaning" | "done";
/** Items the user un-ticked inside a ticked finding, by finding id. */
type Excluded = Record<string, Set<string>>;

const TIERS: { tier: Tier; title: string; blurb: string }[] = [
  { tier: "safe", title: "Safe to clean", blurb: "Rebuilds itself. Nothing you made is touched." },
  { tier: "ask", title: "Your call", blurb: "Your own files or big downloads. Nothing here is ticked for you." },
  { tier: "manual", title: "Do it yourself", blurb: "These need another app or admin rights, so we only explain." },
];

/** "up to 11.5 GB" / "varies" for estimates, a plain size otherwise. */
const sizeLabel = (f: Finding, bytes: number) => (f.estimate ? (bytes > 0 ? `up to ${fmt(bytes)}` : "varies") : fmt(bytes));
/** These run as administrator: Windows shows its own permission prompt first. */
const needsPermission = (f: Finding) => f.action.startsWith("Windows will ask for administrator permission");

const selBytes = (f: Finding, ex: Excluded) => {
  const e = ex[f.id];
  if (!f.selectable || !e || e.size === 0) return f.bytes;
  return f.items.filter((i) => !e.has(i.path)).reduce((s, i) => s + i.bytes, 0);
};
const selCount = (f: Finding, ex: Excluded) => (f.selectable ? f.items.length - (ex[f.id]?.size ?? 0) : f.items.length);

function useDarkMode() {
  // ?scheme=light|dark is a browser-only preview override
  const forced = new URLSearchParams(location.search).get("scheme");
  const [dark, setDark] = useState(() =>
    forced ? forced === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  useEffect(() => {
    if (forced) return;
    const q = window.matchMedia("(prefers-color-scheme: dark)");
    setDark(q.matches);
    const on = (e: MediaQueryListEvent) => setDark(e.matches);
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, [forced]);
  return dark;
}

export default function App() {
  const dark = useDarkMode();
  const [phase, setPhase] = useState<Phase>("idle");
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [cleanProgress, setCleanProgress] = useState<CleanProgress | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [excluded, setExcluded] = useState<Excluded>({});
  const [report, setReport] = useState<CleanReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drives, setDrives] = useState<DriveInfo[]>([]);
  const [drive, setDrive] = useState<string>("C:");
  const [version, setVersion] = useState("");
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [updatePct, setUpdatePct] = useState<number | null | "idle">("idle");
  const [updateNote, setUpdateNote] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(!inTauri && new URLSearchParams(location.search).has("history"));
  const [autoUpdate, setAutoUpdate] = useState(autoUpdateOn());

  useEffect(() => {
    appVersion().then(setVersion).catch(() => {});
    if (!storeBuild && autoUpdate) checkForUpdate().then(setUpdate);
    // Only look once at startup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function checkNow() {
    setUpdateNote("Checking…");
    const u = await checkForUpdate();
    setUpdate(u);
    setUpdateNote(u ? null : "You're on the latest version.");
  }

  async function installNow() {
    setUpdatePct(null);
    try {
      await installUpdate(setUpdatePct);
    } catch (e) {
      setUpdatePct("idle");
      setError(`The update didn't install: ${e}`);
    }
  }

  function toggleAutoUpdate(on: boolean) {
    setAutoUpdate(on);
    try { localStorage.setItem(AUTO_UPDATE_KEY, on ? "on" : "off"); } catch { /* private mode: just keep it for this session */ }
  }

  // Offer every local drive; default to the one holding the user's profile.
  useEffect(() => {
    listDrives()
      .then((list) => {
        setDrives(list);
        const wanted = !inTauri ? new URLSearchParams(location.search).get("drive") : null;
        setDrive(list.find((d) => d.letter === wanted)?.letter ?? list.find((d) => d.hasProfile)?.letter ?? list[0]?.letter ?? "C:");
      })
      .catch((e) => setError(String(e)));
  }, []);

  const safeIds = (r: ScanResult) => new Set(r.findings.filter((x) => x.tier === "safe").map((x) => x.id));
  const scanIdRef = useRef(0);

  async function startScan(d: string = drive) {
    const id = ++scanIdRef.current;
    setDrive(d);
    setScanProgress(null);
    setPhase("scanning");
    setError(null);
    try {
      const r = await scan(d, (p) => {
        if (scanIdRef.current === id) setScanProgress(p);
      });
      if (scanIdRef.current !== id) return;
      setResult(r);
      setChecked(safeIds(r));
      setExcluded({});
      setPhase("results");
    } catch (e) {
      if (scanIdRef.current !== id) return;
      setError(String(e));
      setPhase("idle");
    }
  }

  const chosen = useMemo(() => result?.findings.filter((f) => checked.has(f.id)) ?? [], [result, checked]);
  // Estimates ("up to", "varies") are shown on their rows but never added into totals.
  const chosenBytes = chosen.reduce((s, f) => s + (f.estimate ? 0 : selBytes(f, excluded)), 0);

  function selections(): Selection[] {
    return chosen.map((f) => {
      const ex = excluded[f.id];
      return f.selectable && ex && ex.size > 0
        ? { id: f.id, paths: f.items.filter((i) => !ex.has(i.path)).map((i) => i.path) }
        : { id: f.id };
    });
  }

  async function runClean() {
    setCleanProgress(null);
    setPhase("cleaning");
    try {
      setReport(await clean(selections(), setCleanProgress));
      setPhase("done");
    } catch (e) {
      setError(String(e));
      setPhase("results");
    }
  }

  function toggleFinding(f: Finding) {
    setChecked((prev) => {
      const next = new Set(prev);
      next.has(f.id) ? next.delete(f.id) : next.add(f.id);
      return next;
    });
    setExcluded((prev) => ({ ...prev, [f.id]: new Set() }));
  }

  function toggleItem(f: Finding, path: string) {
    const ex = new Set(excluded[f.id] ?? []);
    const next = new Set(checked);
    if (!next.has(f.id)) {
      // Ticking one item of an unticked finding selects just that item.
      f.items.forEach((i) => i.path !== path && ex.add(i.path));
      next.add(f.id);
    } else {
      ex.has(path) ? ex.delete(path) : ex.add(path);
      if (ex.size === f.items.length) {
        next.delete(f.id);
        ex.clear();
      }
    }
    setChecked(next);
    setExcluded((prev) => ({ ...prev, [f.id]: ex }));
  }

  /** Select all / none in a tab. With `ids`, only those findings (what a search filter shows). */
  function setTier(tier: Tier, on: boolean, ids?: string[]) {
    if (!result) return;
    const targets = result.findings.filter((f) => f.tier === tier && (!ids || ids.includes(f.id)));
    const next = new Set(checked);
    targets.forEach((f) => (on ? next.add(f.id) : next.delete(f.id)));
    setChecked(next);
    setExcluded((ex) => {
      const copy = { ...ex };
      targets.forEach((f) => delete copy[f.id]);
      return copy;
    });
  }

  // Browser-only preview helper (never runs inside the real app): ?demo=results|done|confirm
  useEffect(() => {
    const demo = new URLSearchParams(location.search).get("demo");
    if (inTauri || !demo) return;
    (async () => {
      const wanted = new URLSearchParams(location.search).get("drive") ?? "C:";
      setDrive(wanted);
      const r = await scan(wanted, () => {});
      setResult(r);
      const pick = new URLSearchParams(location.search).get("pick");
      setChecked(pick ? new Set(pick.split(",")) : safeIds(r));
      if (demo === "done" || demo === "small" || demo === "recycled") {
        const ids = demo === "small" ? ["temp-files"] : demo === "recycled" ? ["downloads-disk-images"] : [...safeIds(r)];
        setReport(await clean(ids.map((id) => ({ id }))));
        setPhase("done");
      } else {
        setPhase(demo === "confirm" ? "confirm" : "results");
      }
    })();
  }, []);

  const showResults = (phase === "results" || phase === "confirm") && result;

  return (
    // No className on the provider: Fluent copies it onto the hidden wrapper it creates for pop-ups
    // (dropdown lists, dialogs), and our full-window `.shell` background would then cover the app.
    <FluentProvider theme={dark ? darkTheme : lightTheme}>
      <div className="shell">
      <div className="app">
        <TitleBar />
        <header className="bar">
          <div className="bar-actions">
            {phase === "results" && drives.length > 1 && <DriveSwitcher drives={drives} value={drive} onPick={(d) => startScan(d)} />}
            {phase === "results" && <Button appearance="subtle" icon={<ArrowSync20Regular />} onClick={() => startScan()}>Scan again</Button>}
            <Button appearance="subtle" icon={<History20Regular />} onClick={() => setShowHistory(true)}>History</Button>
          </div>
        </header>
        {update && (
          <MessageBar intent="info" className="gutter" layout="multiline">
            <MessageBarBody>
              <b>DiskBreeze {update.version} is available.</b>{shortNotes(update.notes) && ` ${shortNotes(update.notes)}`}
              {updatePct !== "idle" && <ProgressBar className="gap-top" value={updatePct === null ? undefined : updatePct / 100} />}
            </MessageBarBody>
            {updatePct === "idle" && (
              <MessageBarActions>
                <Button appearance="primary" icon={<ArrowDownload20Regular />} onClick={installNow}>Install and restart</Button>
                <Button appearance="secondary" onClick={() => openTarget(`https://github.com/SC136/diskbreeze/releases/tag/v${update.version}`)}>What's new</Button>
                <Button appearance="transparent" onClick={() => setUpdate(null)}>Not now</Button>
              </MessageBarActions>
            )}
          </MessageBar>
        )}
        {error && <MessageBar intent="error" className="gutter"><MessageBarBody>{error}</MessageBarBody></MessageBar>}

        {phase === "idle" && <Landing drives={drives} drive={drive} onPick={setDrive} onScan={() => startScan()} />}
        {phase === "idle" && (
          <footer className="about">
            <Caption1 className="muted">{APP_NAME} {version && `v${version}`}</Caption1>
            {!storeBuild && (
              <>
                <Button appearance="transparent" size="small" onClick={checkNow}>Check for updates</Button>
                {updateNote && <Caption1 className="muted">{updateNote}</Caption1>}
                <Checkbox size="medium" checked={autoUpdate} onChange={(_, d) => toggleAutoUpdate(!!d.checked)} label="Check on startup" />
              </>
            )}
          </footer>
        )}
        {showHistory && <HistoryDialog onClose={() => setShowHistory(false)} />}
        {phase === "scanning" && <Scanning progress={scanProgress} />}
        {phase === "cleaning" && <Cleaning progress={cleanProgress} />}
        {showResults && (
          <Results
            result={result} info={drives.find((d) => d.letter === drive)} checked={checked} excluded={excluded}
            onFinding={toggleFinding} onItem={toggleItem} onTier={setTier}
          />
        )}
        {showResults && result.findings.length > 0 && (
          <footer className="dock">
            <div className="dock-sum">
              <span className="dock-num">{fmt(chosenBytes)}</span>
              <Caption1 className="muted">selected · {chosen.length} {chosen.length === 1 ? "category" : "categories"}</Caption1>
            </div>
            <div className="dock-actions">
              <Button appearance="subtle" disabled={chosen.length === 0} onClick={() => { setChecked(new Set()); setExcluded({}); }}>Clear</Button>
              <Button appearance="primary" size="large" disabled={chosen.length === 0} onClick={() => setPhase("confirm")}>
                Clean selected
              </Button>
            </div>
          </footer>
        )}
        {phase === "confirm" && (
          <Confirm chosen={chosen} excluded={excluded} bytes={chosenBytes} onCancel={() => setPhase("results")} onGo={runClean} />
        )}
        {phase === "done" && report && result && <Done report={report} result={result} onAgain={() => startScan()} />}
      </div>
      </div>
    </FluentProvider>
  );
}

function HistoryDialog({ onClose }: { onClose: () => void }) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  useEffect(() => { getHistory().then(setEntries).catch(() => setEntries([])); }, []);
  const freed = (e: HistoryEntry) => e.outcomes.filter((o) => o.ok && !o.recycled).reduce((s, o) => s + o.bytes, 0);
  const copy = async (e: HistoryEntry, i: number) => {
    try { await navigator.clipboard.writeText(historyReport(e)); setCopied(i); setTimeout(() => setCopied(null), 1800); } catch { /* clipboard blocked */ }
  };
  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className="history-surface">
        <DialogBody>
          <DialogTitle>Cleanup history</DialogTitle>
          <DialogContent>
            <Caption1 className="muted">A log of every cleanup, kept only on this computer.</Caption1>
            {entries === null && <Spinner size="small" />}
            {entries?.length === 0 && <Body1 className="gap-top">Nothing cleaned yet. After your first cleanup, it shows up here.</Body1>}
            <div className="history-list">
              {entries?.map((e, i) => (
                <details key={e.when + i} className="history-entry">
                  <summary>
                    <span className="h-when">{new Date(e.when).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>
                    <span className="muted h-drive">{e.drive}</span>
                    <span className="h-freed">{fmt(freed(e))} freed</span>
                    {e.outcomes.some((o) => !o.ok) && <Badge appearance="tint" color="warning" size="small">problems</Badge>}
                  </summary>
                  <ul className="h-outcomes">
                    {e.outcomes.map((o, j) => (
                      <li key={j}>
                        <span className={o.ok ? "ok" : "bad"}>{o.ok ? <CheckmarkCircle20Filled /> : <DismissCircle20Filled />}</span>
                        <div className="c-name">
                          <Text weight="semibold">{o.name}</Text>
                          {o.message && <Caption1 className="err">{o.message}</Caption1>}
                          {o.recycled && <Caption1 className="muted">Moved to the Recycle Bin</Caption1>}
                          {o.paths.length > 0 && <Caption1 className="muted h-path" title={o.paths.join("\n")}>{o.paths.length === 1 ? o.paths[0] : `${o.paths[0]} and ${o.paths.length - 1} more`}</Caption1>}
                        </div>
                        {o.ok && <Text weight="semibold">{fmt(o.bytes)}</Text>}
                      </li>
                    ))}
                  </ul>
                  <div className="h-actions">
                    <Button size="small" appearance="subtle" icon={<Copy20Regular />} onClick={() => copy(e, i)}>{copied === i ? "Copied" : "Copy report"}</Button>
                    <Caption1 className="muted">DiskBreeze {e.appVersion} · {fmtGB(e.freeBefore)} → {fmtGB(e.freeAfter)} free</Caption1>
                  </div>
                </details>
              ))}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={() => openHistoryFolder()}>Open log folder</Button>
            <Button appearance="primary" onClick={onClose}>Close</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

interface LandingProps { drives: DriveInfo[]; drive: string; onPick: (d: string) => void; onScan: () => void }

function Landing({ drives, drive, onPick, onScan }: LandingProps) {
  const picked = drives.find((d) => d.letter === drive);
  return (
    <main className="center">
      <img src="/logo.svg" alt="" width={84} height={84} />
      <LargeTitle as="h1">Find out what's filling your disk</LargeTitle>
      <Body1 className="lead">
        {APP_NAME} looks for caches, old build folders, forgotten downloads and big games, explains each one in plain
        English, and only cleans what you tick. Scanning changes nothing.
      </Body1>

      {drives.length > 1 && (
        <div className="drives" role="radiogroup" aria-label="Drive to scan">
          {drives.map((d) => {
            const used = d.total > 0 ? (d.total - d.free) / d.total : 0;
            const on = d.letter === drive;
            return (
              <button key={d.letter} type="button" role="radio" aria-checked={on} className={`drive ${on ? "on" : ""}`} onClick={() => onPick(d.letter)}>
                <div className="drive-top">
                  <span className="drive-letter">{d.letter}</span>
                  <span className="drive-label">{d.label || "Local disk"}</span>
                  {d.hasProfile && <Badge appearance="tint" color="brand" size="small">Windows</Badge>}
                  {d.removable && <Badge appearance="tint" color="informative" size="small">Removable</Badge>}
                </div>
                <div className="bar-track"><div className="bar-fill" style={{ width: `${Math.round(used * 100)}%` }} /></div>
                <Caption1 className="muted">{fmt(d.free)} free of {fmt(d.total)}</Caption1>
              </button>
            );
          })}
        </div>
      )}

      <Button appearance="primary" size="large" onClick={onScan}>
        {drives.length > 1 ? `Scan drive ${drive}` : "Scan my computer"}
      </Button>
      <Caption1 className="muted lead">
        {picked && !picked.hasProfile
          ? "Looks for old code projects, big old files, Steam games and this drive's Recycle Bin. App caches and Downloads live on your Windows drive."
          : "Takes about a minute. Personal files go to the Recycle Bin first."}
      </Caption1>
    </main>
  );
}

function DriveSwitcher({ drives, value, onPick }: { drives: DriveInfo[]; value: string; onPick: (d: string) => void }) {
  const selected = drives.find((d) => d.letter === value) ?? drives[0];
  if (!selected) return null;
  const label = (d: DriveInfo) => `${d.letter} ${d.label || "Local disk"} · ${fmt(d.free)} free`;
  return (
    <Dropdown
      className="drive-switch" aria-label="Drive" size="small"
      value={label(selected)}
      selectedOptions={[value]}
      onOptionSelect={(_, d) => d.optionValue && d.optionValue !== value && onPick(d.optionValue)}
    >
      {drives.map((d) => <Option key={d.letter} value={d.letter} text={label(d)}>{label(d)}</Option>)}
    </Dropdown>
  );
}

function Scanning({ progress }: { progress: ScanProgress | null }) {
  const runningStep = progress && progress.completed < progress.total;
  return (
    <main className="center">
      <div className="clean-progress">
        <Subtitle2 as="h1">Scanning</Subtitle2>
        <div className="clean-progress-status" role="status">
          <Body1>{progress?.detail ?? "Starting…"}</Body1>
          {runningStep && <Caption1 className="muted">Step {progress.completed + 1} of {progress.total}</Caption1>}
        </div>
        {progress ? (
          <div className="scan-segments" role="progressbar" aria-label="Scan progress"
            aria-valuemin={0} aria-valuenow={progress.completed} aria-valuemax={progress.total}
            aria-valuetext={`${progress.completed} of ${progress.total} steps finished`}>
            {Array.from({ length: progress.total }, (_, index) => (
              <span key={index} className={index < progress.completed ? "complete" : undefined} />
            ))}
          </div>
        ) : <ProgressBar aria-label="Starting scan" />}
        <Caption1 className="muted">Scanning large folders may briefly slow down your PC.</Caption1>
      </div>
    </main>
  );
}

function Cleaning({ progress }: { progress: CleanProgress | null }) {
  const detail = progress?.current ?? (progress ? "Preparing results…" : "Getting started…");
  return (
    <main className="center">
      <div className="clean-progress">
        <Subtitle2 as="h1">Cleaning</Subtitle2>
        <div className="clean-progress-status" role="status">
          <Body1>{detail}</Body1>
          {progress && progress.total > 0 && (
            <Caption1 className="muted">{progress.completed} of {progress.total} finished</Caption1>
          )}
        </div>
        <ProgressBar aria-label="Cleanup progress" value={progress?.completed} max={progress?.total || 1} />
        <Caption1 className="muted">Large folders can take longer.</Caption1>
      </div>
    </main>
  );
}

function Ring({ pct }: { pct: number }) {
  const r = 42, c = 2 * Math.PI * r;
  const color = pct > 0.9 ? "var(--colorPaletteRedForeground1)" : pct > 0.8 ? "var(--colorPaletteDarkOrangeForeground1)" : "var(--colorBrandForeground1)";
  return (
    <div className="ring" role="img" aria-label={`${Math.round(pct * 100)}% full`}>
      <svg viewBox="0 0 100 100">
        <circle cx="50" cy="50" r={r} fill="none" stroke="var(--colorNeutralStroke2)" strokeWidth="11" />
        <circle cx="50" cy="50" r={r} fill="none" stroke={color} strokeWidth="11" strokeLinecap="round"
          strokeDasharray={`${c * pct} ${c}`} transform="rotate(-90 50 50)" />
      </svg>
      <div className="ring-c"><b>{Math.round(pct * 100)}%</b><span>full</span></div>
    </div>
  );
}

interface ResultsProps {
  result: ScanResult; info?: DriveInfo; checked: Set<string>; excluded: Excluded;
  onFinding: (f: Finding) => void; onItem: (f: Finding, path: string) => void; onTier: (t: Tier, on: boolean, ids?: string[]) => void;
}

function Results({ result, info, checked, excluded, onFinding, onItem, onTier }: ResultsProps) {
  const { disk } = result;
  const used = disk.total > 0 ? (disk.total - disk.free) / disk.total : 0;
  const reclaimable = result.findings.filter((f) => f.tier !== "manual" && !f.estimate).reduce((s, f) => s + f.bytes, 0);
  const tiers = TIERS.filter((t) => result.findings.some((f) => f.tier === t.tier));
  // ?tab= and ?open= are browser-only preview helpers
  const preview = new URLSearchParams(location.search);
  const rawTab = !inTauri ? preview.get("tab") : null;
  const validTab = TIERS.some((t) => t.tier === rawTab) ? (rawTab as Tier) : null;
  const [tab, setTab] = useState<Tier>(validTab || tiers[0]?.tier || "safe");
  const [open, setOpen] = useState<string | null>(!inTauri ? preview.get("open") : null);
  const [search, setSearch] = useState("");
  const [copied, setCopied] = useState(false);

  const list = result.findings.filter((f) => f.tier === tab);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (f) =>
        f.name.toLowerCase().includes(q) ||
        f.category.toLowerCase().includes(q) ||
        f.what.toLowerCase().includes(q) ||
        f.items.some((i) => i.path.toLowerCase().includes(q) || (i.note && i.note.toLowerCase().includes(q)))
    );
  }, [list, search]);

  const max = Math.max(...list.map((f) => f.bytes), 1);
  const current = TIERS.find((t) => t.tier === tab)!;
  const allOn = filtered.length > 0 && filtered.every((f) => checked.has(f.id));

  const copyTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  async function copyReport() {
    try {
      await navigator.clipboard.writeText(scanReport(result));
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked */
    }
  }

  const hero = (
    <section className="hero">
      <h1 className="sr-only">Scan results for drive {disk.mount.replace("\\", "")}</h1>
      <Ring pct={used} />
      <div className="hero-text">
        <Caption1 className="muted">Drive {disk.mount.replace("\\", "")}</Caption1>
        <div><span className="hero-free">{fmt(disk.free)}</span><Body1 className="muted"> free of {fmt(disk.total)}</Body1></div>
        {result.findings.length > 0 && (
          <Body1>
            Up to <b>{fmt(reclaimable)}</b> can be cleaned.
            {result.staleProjects > 0 && <> Build files in <b>{result.staleProjects}</b> old projects were found; <b>{result.activeProjects}</b> active ones were left alone.</>}
          </Body1>
        )}
      </div>
    </section>
  );

  if (result.findings.length === 0) {
    return (
      <main className="results">
        {hero}
        <div className="empty">
          <CheckmarkCircle20Filled className="empty-icon" />
          <Subtitle2 as="h2">Nothing to clean on this drive</Subtitle2>
          <Body1 className="muted">
            {info?.removable
              ? "This looks like a storage or installer drive. DiskBreeze found no old projects, big loose files or leftovers here, and it leaves bootable media alone."
              : "DiskBreeze found no old projects, big loose files or leftovers here."}
          </Body1>
        </div>
      </main>
    );
  }

  return (
    <main className="results">
      {hero}

      <TabList selectedValue={tab} onTabSelect={(_, d) => { setTab(d.value as Tier); setOpen(null); }} size="large" className="tabs">
        {tiers.map((t) => {
          const items = result.findings.filter((f) => f.tier === t.tier);
          return (
            <Tab key={t.tier} value={t.tier}>
              {t.title}
              <span className="tab-meta">{fmt(items.reduce((s, f) => s + f.bytes, 0))}</span>
            </Tab>
          );
        })}
      </TabList>

      <div className="toolbar">
        <div className="toolbar-left">
          <SearchBox
            size="small"
            placeholder={`Filter ${current.title.toLowerCase()}…`}
            value={search}
            onChange={(_, d) => setSearch(d.value)}
            className="search-box"
            aria-label="Filter findings"
          />
          <Caption1 className="muted toolbar-blurb">{current.blurb}</Caption1>
        </div>
        <div className="toolbar-actions">
          <Button appearance="subtle" size="small" icon={<Copy20Regular />} onClick={copyReport}>
            {copied ? "Report copied" : "Copy report"}
          </Button>
          {tab !== "manual" && (
            <Button appearance="transparent" size="small" disabled={filtered.length === 0} onClick={() => onTier(tab, !allOn, filtered.map((f) => f.id))}>
              {allOn ? "Select none" : "Select all"}
            </Button>
          )}
        </div>
      </div>

      <div className="rows">
        {filtered.map((f) => (
          <Row
            key={f.id} f={f} max={max} ex={excluded} on={checked.has(f.id)} open={open === f.id}
            onOpen={() => setOpen(open === f.id ? null : f.id)}
            onToggle={() => onFinding(f)} onItem={(p) => onItem(f, p)}
          />
        ))}
        {filtered.length === 0 && search && (
          <div className="empty-search">
            <Body1 className="muted">No findings matching &ldquo;{search}&rdquo; in {current.title}.</Body1>
            <Button appearance="subtle" size="small" onClick={() => setSearch("")}>Clear search</Button>
          </div>
        )}
      </div>
    </main>
  );
}

interface RowProps {
  f: Finding; max: number; ex: Excluded; on: boolean; open: boolean;
  onOpen: () => void; onToggle: () => void; onItem: (path: string) => void;
}

function Row({ f, max, ex, on, open, onOpen, onToggle, onItem }: RowProps) {
  const manual = f.tier === "manual";
  // These list "Name · detail" in the note, and the name isn't a file path.
  const steam = f.id === "steam-games" || f.id === "installed-apps";
  const excl = ex[f.id];
  const partial = on && f.selectable && !!excl && excl.size > 0;
  const shown = partial ? selBytes(f, ex) : f.bytes;
  return (
    <article className={`row ${on ? "on" : ""} ${open ? "open" : ""}`}>
      <div className="row-head">
        {manual ? <span className="chk-gap" /> : (
          <Checkbox checked={partial ? "mixed" : on} onChange={onToggle} aria-label={`Select ${f.name}`} />
        )}
        <div
          className="row-click"
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={onOpen}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onOpen();
            }
          }}
        >
          <div className="row-main">
            <div className="row-title">
              <Text weight="semibold" size={400}>{f.name}</Text>
              <Badge appearance="tint" color="informative" size="small">{f.category}</Badge>
              {partial && <Badge appearance="tint" color="brand" size="small">{selCount(f, ex)} of {f.items.length}</Badge>}
            </div>
            {!open && <Body1 className="row-what">{f.what}</Body1>}
          </div>
          <div className="row-size">
            <Text weight="semibold" size={500}>{sizeLabel(f, shown)}</Text>
            <div className="bar-track"><div className="bar-fill" style={{ width: `${Math.max(2, (shown / max) * 100)}%` }} /></div>
          </div>
        </div>
        <Button appearance="subtle" size="small" aria-expanded={open} aria-label={open ? "Hide details" : "Show details"}
          icon={open ? <ChevronUp20Regular /> : <ChevronDown20Regular />} onClick={onOpen} />
      </div>

      {open && (
        <div className="row-body">
          <Body1>{f.what}</Body1>
          {f.after && !manual && <Caption1 className="muted">After: {f.after}</Caption1>}
          {manual && f.how && <Caption1 className="muted">{f.how}</Caption1>}
          <div className="row-meta">
            <Caption1 className="muted">{f.action}</Caption1>
            {f.open && <Button appearance="transparent" size="small" icon={<Open16Regular />} onClick={() => openTarget(f.open!)}>Open</Button>}
          </div>
          {f.items.length > 0 && (
            <ul className="items">
              {f.items.slice(0, 200).map((i) => {
                const name = steam ? i.note?.split(" · ")[0] ?? i.path : i.path.split("\\").pop() ?? i.path;
                const sep = i.path.lastIndexOf("\\");
                const parent = sep > 0 ? i.path.slice(0, sep) : "";
                const sub = steam
                  ? i.note?.split(" · ").slice(1).join(" · ")
                  : [parent, i.note].filter(Boolean).join(" · ");
                return (
                  <li key={i.path}>
                    {f.selectable
                      ? <Checkbox checked={on && !excl?.has(i.path)} onChange={() => onItem(i.path)} aria-label={`Select ${name}`} />
                      : <span className="chk-gap" />}
                    <div className="item-main" title={i.path}>
                      <Text size={300} weight="semibold" className="item-name">{name}</Text>
                      {sub && <Caption1 className="muted item-sub">{sub}</Caption1>}
                    </div>
                    <Text size={200} weight="semibold" className="item-size">{fmt(i.bytes)}</Text>
                    {i.open
                      ? <Button appearance="transparent" size="small" icon={<Open16Regular />} onClick={() => openTarget(i.open!)}>Uninstall…</Button>
                      : <Button appearance="transparent" size="small" icon={<FolderOpen16Regular />} onClick={() => reveal(i.path)}>Show</Button>}
                  </li>
                );
              })}
              {f.items.length > 200 && <li className="more"><Caption1 className="muted">…and {f.items.length - 200} more, included with the selection above</Caption1></li>}
            </ul>
          )}
        </div>
      )}
    </article>
  );
}

function Confirm({ chosen, excluded, bytes, onCancel, onGo }: { chosen: Finding[]; excluded: Excluded; bytes: number; onCancel: () => void; onGo: () => void }) {
  // Folders and caches that are removed outright (not recycled, not an admin step, not Recycle Bin, not OneDrive).
  const permanent = chosen.some(
    (f) => !f.recycles && !needsPermission(f) && f.id !== "recycle-bin" && f.id !== "onedrive-free-up" && !f.id.startsWith("docker-")
  );
  const binSelected = chosen.some((f) => f.id === "recycle-bin");
  const admin = chosen.filter(needsPermission);
  const oneDrive = chosen.some((f) => f.id === "onedrive-free-up");
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && onCancel()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Clean {fmt(bytes)}?</DialogTitle>
          <DialogContent>
            <ul className="plan">
              {chosen.map((f) => {
                const partial = f.selectable && (excluded[f.id]?.size ?? 0) > 0;
                return (
                  <li key={f.id}>
                    <b>{f.name}{partial && <span className="muted"> · {selCount(f, excluded)} of {f.items.length} items</span>}</b>
                    <span>{sizeLabel(f, selBytes(f, excluded))}</span>
                    <em>{f.action}</em>
                    {needsPermission(f) && f.after && <em className="plan-after">{f.after}</em>}
                  </li>
                );
              })}
            </ul>
            {permanent && (
              <MessageBar intent="warning" className="gap-top"><MessageBarBody>
                Caches and build folders are deleted for good. They rebuild themselves, but they won't be in the Recycle Bin.
              </MessageBarBody></MessageBar>
            )}
            {binSelected && (
              <MessageBar intent="warning" className="gap-top"><MessageBarBody>
                Emptying the Recycle Bin is permanent. Open the bin first if you might want something back.
              </MessageBarBody></MessageBar>
            )}
            {admin.length > 0 && (
              <MessageBar intent="info" className="gap-top"><MessageBarBody>
                Windows will show a permission prompt for: {admin.map((f) => f.name).join(", ")}. Nothing runs unless you allow it, and a few of these take a few minutes.
              </MessageBarBody></MessageBar>
            )}
            {oneDrive && (
              <MessageBar intent="info" className="gap-top"><MessageBarBody>
                OneDrive files stay safe in the cloud. Here they become online-only and download again when you open them.
              </MessageBarBody></MessageBar>
            )}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onCancel}>Cancel</Button>
            <Button appearance="primary" onClick={onGo}>Yes, clean it</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function Done({ report, result, onAgain }: { report: CleanReport; result: ScanResult; onAgain: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [currentReport, setCurrentReport] = useState<CleanReport>(report);
  const [emptyingBin, setEmptyingBin] = useState(false);
  const [binEmptiedMsg, setBinEmptiedMsg] = useState<string | null>(null);

  useEffect(() => {
    setCurrentReport(report);
    setBinEmptiedMsg(null);
    setSaved(null);
    setSaveError(null);
    setEmptyingBin(false);
  }, [report]);

  const freed = freedBytes(currentReport);
  const done = currentReport.outcomes.filter((o) => o.ok);
  const failed = currentReport.outcomes.filter((o) => !o.ok);
  const recycled = done.filter((o) => o.recycled).reduce((s, o) => s + o.bytes, 0);
  const allRecycled = freed === 0 && recycled > 0;
  const displayBytes = allRecycled ? recycled : freed;
  const { n, unit } = fmtParts(displayBytes);
  const name = (id: string) => result.findings.find((f) => f.id === id)?.name ?? id;
  const rows: CleanedRow[] = done.filter((o) => o.bytes > 0).map((o) => ({ name: name(o.id), bytes: o.bytes, recycled: o.recycled }));

  async function handleEmptyBin() {
    setEmptyingBin(true);
    setSaveError(null);
    try {
      const binReport = await emptyRecycleBin();
      const reclaimed = binReport.outcomes.find((o) => o.id === "recycle-bin")?.bytes ?? recycled;
      setCurrentReport((prev) => {
        const updatedOutcomes = prev.outcomes.map((o) =>
          o.recycled ? { ...o, recycled: false } : o
        );
        const newFree = Math.max(prev.after.free, binReport.after.free);
        return {
          before: prev.before,
          after: { ...prev.after, free: newFree },
          outcomes: updatedOutcomes,
        };
      });
      const mount = currentReport.before.mount.replace("\\", "") || "Drive";
      setBinEmptiedMsg(`Recycle Bin emptied! ${fmt(reclaimed > 0 ? reclaimed : recycled)} permanently reclaimed on ${mount}.`);
    } catch (e) {
      setSaveError(`Failed to empty Recycle Bin: ${e}`);
    } finally {
      setEmptyingBin(false);
    }
  }

  async function save() {
    if (!ref.current) return;
    setSaveError(null);
    try {
      const url = await toPng(ref.current, { pixelRatio: 2, cacheBust: true });
      setSaved(await savePoster(url.split(",")[1]));
    } catch (e) {
      setSaveError(`Couldn't save the card: ${e}`);
    }
  }

  return (
    <main className="done">
      <div className="done-left">
        <h1 className="sr-only">{failed.length > 0 ? "Cleanup finished with some problems" : "Cleanup complete"}</h1>
        <Caption1 className="muted">{failed.length > 0 ? "Finished with some problems" : "All done"}</Caption1>
        <div className="free">
          <LargeTitle as="span">{n} {unit}</LargeTitle>
          <Body1 className="muted">
            {allRecycled ? " moved to Recycle Bin" : recycled > 0 ? ` freed (+ ${fmt(recycled)} in Recycle Bin)` : " freed"}
          </Body1>
        </div>
        <div className="stat-row">
          <div className="stat"><Caption1 className="muted">Free before</Caption1><b>{fmtGB(currentReport.before.free)}</b></div>
          <div className="stat"><Caption1 className="muted">Free now</Caption1><b>{fmtGB(currentReport.after.free)}</b></div>
          {recycled > 0 && (
            <div className="stat"><Caption1 className="muted">In Recycle Bin</Caption1><b>{fmt(recycled)}</b></div>
          )}
          <div className="stat"><Caption1 className="muted">Cleaned</Caption1><b>{done.length} of {currentReport.outcomes.length}</b></div>
        </div>
        {binEmptiedMsg && (
          <MessageBar intent="success">
            <MessageBarBody>{binEmptiedMsg}</MessageBarBody>
          </MessageBar>
        )}
        {recycled > 0 && !binEmptiedMsg && (
          <MessageBar intent="info" layout="multiline">
            <MessageBarBody>
              <b>{fmt(recycled)} was moved to the Recycle Bin for safety.</b> It still uses drive space until the bin is emptied.
            </MessageBarBody>
            <MessageBarActions>
              <Button
                appearance="primary"
                size="small"
                disabled={emptyingBin}
                id="empty-bin-btn"
                onClick={handleEmptyBin}
              >
                {emptyingBin ? "Emptying…" : "Empty Recycle Bin"}
              </Button>
              <Button
                appearance="subtle"
                size="small"
                disabled={emptyingBin}
                onClick={() => openTarget("shell:RecycleBinFolder")}
              >
                Open Recycle Bin
              </Button>
            </MessageBarActions>
          </MessageBar>
        )}
        {failed.length > 0 && (
          <MessageBar intent="warning"><MessageBarBody>
            {failed.length} {failed.length === 1 ? "item" : "items"} couldn't be cleaned. Files in use are skipped, so close the app and scan again.
          </MessageBarBody></MessageBar>
        )}

        <Subtitle2 as="h2">What happened</Subtitle2>
        <ul className="cleaned">
          {currentReport.outcomes.map((o) => (
            <li key={o.id}>
              <span className={o.ok ? "ok" : "bad"}>{o.ok ? <CheckmarkCircle20Filled /> : <DismissCircle20Filled />}</span>
              <div className="c-name">
                <Text weight="semibold">{name(o.id)}</Text>
                {!o.ok && <Caption1 className="err">{o.message}</Caption1>}
                {o.ok && o.recycled && <Caption1 className="muted">Moved to the Recycle Bin</Caption1>}
                {o.ok && !o.recycled && o.message && <Caption1 className="muted">{o.message}</Caption1>}
              </div>
              {o.ok && <Text weight="semibold">{fmt(o.bytes)}</Text>}
            </li>
          ))}
        </ul>

        <div className="done-actions">
          <Button appearance="primary" size="large" onClick={save}>Save share card</Button>
          <Button appearance="secondary" size="large" disabled={emptyingBin} onClick={onAgain}>Scan again</Button>
        </div>
        {saved && <Caption1 className="muted">Saved to {saved}</Caption1>}
        {saveError && <Caption1 className="err">{saveError}</Caption1>}
      </div>
      <div className="poster-frame"><div className="poster-scale"><Poster ref={ref} report={currentReport} rows={rows} /></div></div>
    </main>
  );
}
