import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Check, Link2, Link2Off, RefreshCw, X } from "lucide-react";
import {
  anilistBeginOAuthLogin,
  anilistConnect,
  anilistDisconnect,
  anilistGetStatus,
  anilistListLinkedSeries,
  anilistSetGlobalAutoSync,
  anilistSyncSeriesNow,
  anilistUnlinkSeries,
  anilistUpdateSeriesLink,
  isTauriRuntime,
} from "../lib/ipc";
import type {
  AniListAccountStatusDto,
  AniListSeriesLinkDto,
} from "../types/olive";

interface AniListModalProps {
  onClose: () => void;
  onStatusChange?: (status: AniListAccountStatusDto) => void;
}

export function AniListModal({ onClose, onStatusChange }: AniListModalProps) {
  const [status, setStatus] = useState<AniListAccountStatusDto | null>(null);
  const [links, setLinks] = useState<AniListSeriesLinkDto[]>([]);
  const [tokenInput, setTokenInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [busySeriesId, setBusySeriesId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    anilistGetStatus()
      .then((st) => {
        if (!cancelled) {
          setStatus(st);
          onStatusChange?.(st);
        }
      })
      .catch(() => {});
    anilistListLinkedSeries()
      .then((list) => {
        if (!cancelled) setLinks(list);
      })
      .catch(() => {});

    let unlistenAuth: (() => void) | null = null;
    let unlistenSync: (() => void) | null = null;

    listen<AniListAccountStatusDto>("anilist-auth-updated", (event) => {
      if (!cancelled) {
        setStatus(event.payload);
        onStatusChange?.(event.payload);
        setTokenInput("");
        setError(null);
        setNotice(`Connected as ${event.payload.viewerName ?? "AniList user"}.`);
      }
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlistenAuth = stop;
      })
      .catch(() => {});

    listen<AniListSeriesLinkDto>("anilist-sync-updated", (event) => {
      if (!cancelled) {
        setLinks((prev) =>
          prev.map((l) =>
            l.seriesId === event.payload.seriesId ? event.payload : l
          )
        );
      }
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlistenSync = stop;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlistenAuth) unlistenAuth();
      if (unlistenSync) unlistenSync();
    };
  }, [onStatusChange]);

  const handleSignIn = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await anilistBeginOAuthLogin();
      setNotice(
        "Browser opened — click Authorize on AniList. If AniList displays a token, paste it below."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectToken = async () => {
    const clean = tokenInput.trim();
    if (!clean) {
      setError("Paste your AniList access token first.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const st = await anilistConnect({ accessToken: clean });
      setStatus(st);
      onStatusChange?.(st);
      setTokenInput("");
      setNotice(`Connected as ${st.viewerName ?? "AniList user"}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const st = await anilistDisconnect();
      setStatus(st);
      onStatusChange?.(st);
      setNotice("Disconnected from AniList.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleGlobal = async () => {
    if (!status) return;
    setBusy(true);
    setError(null);
    try {
      const st = await anilistSetGlobalAutoSync(!status.autoSyncEnabled);
      setStatus(st);
      onStatusChange?.(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSeriesAuto = async (link: AniListSeriesLinkDto) => {
    setBusySeriesId(link.seriesId);
    setError(null);
    try {
      const updated = await anilistUpdateSeriesLink({
        seriesId: link.seriesId,
        autoSync: !link.autoSync,
      });
      setLinks((prev) =>
        prev.map((l) => (l.seriesId === updated.seriesId ? updated : l))
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySeriesId(null);
    }
  };

  const handleSyncSeries = async (link: AniListSeriesLinkDto) => {
    setBusySeriesId(link.seriesId);
    setError(null);
    setNotice(null);
    try {
      const res = await anilistSyncSeriesNow(link.seriesId);
      setLinks((prev) =>
        prev.map((l) => (l.seriesId === res.link.seriesId ? res.link : l))
      );
      setNotice(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySeriesId(null);
    }
  };

  const handleUnlinkSeries = async (seriesId: number) => {
    setBusySeriesId(seriesId);
    setError(null);
    try {
      await anilistUnlinkSeries(seriesId);
      setLinks((prev) => prev.filter((l) => l.seriesId !== seriesId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySeriesId(null);
    }
  };

  return (
    <>
      <div
        className="settings-backdrop"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="AniList"
      >
        <header className="drawer-header">
          <h2
            className="drawer-title"
            style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
          >
            <Link2 size={17} strokeWidth={1.75} aria-hidden="true" />
            AniList Tracking
          </h2>
          <button
            type="button"
            className="btn btn-icon btn-ghost"
            aria-label="Close AniList"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <div className="drawer-body olive-scroll">
          <div className="control-group">
            <div className="control-label">Account</div>
            <div
              className="storage-row"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <p className="desk-meta" style={{ margin: 0 }}>
                Sign in with your AniList account to track manga and light
                novels. You can toggle automatic updates on or off for every
                series individually.
              </p>

              {status?.connected ? (
                <>
                  <div
                    className="desk-meta"
                    style={{
                      margin: 0,
                      fontWeight: 600,
                      color: "var(--ink-primary)",
                    }}
                  >
                    Connected as {status.viewerName ?? "AniList user"}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className={`btn ${status.autoSyncEnabled ? "btn-active" : ""}`}
                      style={{ flex: 1, height: 32 }}
                      disabled={busy}
                      aria-pressed={status.autoSyncEnabled}
                      onClick={() => void handleToggleGlobal()}
                    >
                      Auto-Update AniList: {status.autoSyncEnabled ? "On" : "Off"}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 32 }}
                      disabled={busy}
                      onClick={() => void handleDisconnect()}
                    >
                      Disconnect
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ height: 36 }}
                    disabled={busy}
                    onClick={() => void handleSignIn()}
                  >
                    {busy ? "Opening AniList..." : "Sign in with AniList"}
                  </button>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      type="password"
                      className="search-input"
                      style={{ flex: 1, paddingLeft: 10, height: 32 }}
                      placeholder="Paste token from AniList (if shown)..."
                      aria-label="AniList access token"
                      value={tokenInput}
                      onChange={(e) => {
                        setTokenInput(e.target.value);
                        setError(null);
                        setNotice(null);
                      }}
                    />
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 32, whiteSpace: "nowrap" }}
                      disabled={busy || !tokenInput.trim()}
                      onClick={() => void handleConnectToken()}
                    >
                      Connect
                    </button>
                  </div>
                </>
              )}

              {notice && (
                <div className="scan-banner" role="status" style={{ margin: 0 }}>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Check size={13} strokeWidth={2} aria-hidden="true" />
                    {notice}
                  </span>
                </div>
              )}
              {error && (
                <div
                  className="desk-meta"
                  role="alert"
                  style={{ color: "var(--ink-primary)", margin: 0 }}
                >
                  {error}
                </div>
              )}
            </div>
          </div>

          <div className="control-group">
            <div className="control-label">
              Linked Series ({links.length})
            </div>
            {links.length === 0 ? (
              <div
                className="storage-row"
                style={{ fontSize: 12, color: "var(--ink-secondary)" }}
              >
                No series are linked to AniList yet. Open any manga or light
                novel series in your library and click{" "}
                <strong>Link to AniList</strong> to track it.
              </div>
            ) : (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-surface)",
                  borderRadius: 0,
                }}
              >
                {links.map((link, idx) => (
                  <div
                    key={link.seriesId}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 10,
                      padding: "10px 12px",
                      borderBottom:
                        idx < links.length - 1
                          ? "1px solid var(--border-subtle)"
                          : "none",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                      <div
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          color: "var(--ink-primary)",
                        }}
                      >
                        {link.seriesName}
                      </div>
                      <div className="desk-meta" style={{ fontSize: 11 }}>
                        {link.mediaTitle} ·{" "}
                        {link.lastSyncedProgress > 0
                          ? `Synced ${link.syncUnit === "volumes" ? "Vol." : "Ch."} ${link.lastSyncedProgress}`
                          : "Not synced yet"}
                      </div>
                      {link.lastError && (
                        <div
                          className="desk-meta"
                          style={{
                            fontSize: 11,
                            color: "var(--ink-primary)",
                            marginTop: 2,
                          }}
                        >
                          {link.lastError}
                        </div>
                      )}
                    </div>

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexShrink: 0,
                      }}
                    >
                      <button
                        type="button"
                        className={`btn ${link.autoSync ? "btn-active" : ""}`}
                        style={{ height: 28, fontSize: 11 }}
                        disabled={busySeriesId === link.seriesId}
                        aria-pressed={link.autoSync}
                        onClick={() => void handleToggleSeriesAuto(link)}
                      >
                        Auto: {link.autoSync ? "On" : "Off"}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 28, fontSize: 11 }}
                        disabled={
                          busySeriesId === link.seriesId || !status?.connected
                        }
                        onClick={() => void handleSyncSeries(link)}
                      >
                        <RefreshCw
                          size={12}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        Sync
                      </button>
                      <button
                        type="button"
                        className="btn btn-icon btn-ghost"
                        style={{ width: 28, height: 28 }}
                        title="Unlink from AniList"
                        aria-label={`Unlink ${link.seriesName} from AniList`}
                        disabled={busySeriesId === link.seriesId}
                        onClick={() => void handleUnlinkSeries(link.seriesId)}
                      >
                        <Link2Off
                          size={13}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
