// What the sharing forms send, apart from how they look, so that tests can check it.
import type { HttpListener, UploadLimits } from "./api";

export const EXPIRY = [["1d", "1 day"], ["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"], ["never", "Never"]] as const;
/** What "Renew…" starts with. A computer's access has no end by itself, and renewing mustn't give it one. */
export const renewFor = (share: { computer?: boolean }) => share.computer ? "never" : "30d";
/** How long a link can be opened. "" leaves it to the machine, which knows the default for its kind. */
export const linkLifetimes = (standard: string) => [["", `${standard} (default)`], ["1h", "1 hour"], ["3d", "3 days"], ["30d", "30 days"], ["never", "No limit"]] as const;
/** Other… with nothing typed yet. It is not "", which stands for the default. */
export const typedTime = (text: string): string | null => text.trim() ? text : null;

export type ShareForm = {
  profiles: string[]; via: string[]; signal: string; label: string; expires: string | null; inviteTtl: string | null;
  devices: string; approve: boolean; reusable: boolean;
};

/** Everything that a share needs is there. A time that was asked for and not typed is missing, not the default. */
export const shareReady = (f: ShareForm) => f.profiles.length > 0 && (f.via.length > 0 || !!f.signal.trim()) && !!f.expires && f.inviteTtl !== null;

/** Empty fields are left out: the machine's defaults depend on the others (a reusable invite is for 100 devices, another for 1). */
export function shareBody(f: ShareForm) {
  const signal = f.signal.trim();
  return {
    profiles: f.profiles, via: signal ? [...f.via, `webrtc=${signal}`] : f.via, label: f.label.trim() || undefined,
    expires: f.expires, inviteTtl: f.inviteTtl || undefined, devices: f.devices.trim() ? Number(f.devices) : undefined,
    approve: f.approve, reusable: f.reusable,
  };
}

/** A byte count as `rech listener set --upload-max-bytes` takes it: 25m rather than 26214400. */
export function byteSize(bytes: number): string {
  for (const [unit, size] of [["g", 1024 ** 3], ["m", 1024 ** 2], ["k", 1024]] as const) if (bytes % size === 0) return `${bytes / size}${unit}`;
  return String(bytes);
}

export type LimitsForm = { types: string; max: string; dirs: string[] };
export const limitsForm = (l: UploadLimits): LimitsForm => ({ types: (l.contentTypes ?? []).join(", "), max: l.maxBytes ? byteSize(l.maxBytes) : "", dirs: l.hostDirs });

/** Only what was changed, or null: an admin key may change some of it and not the rest. */
export function limitsBody(before: UploadLimits, form: LimitsForm): Partial<{ contentTypes: string[] | null; maxBytes: string | null; hostDirs: string[] }> | null {
  const was = limitsForm(before), dirs = form.dirs.map(d => d.trim()).filter(Boolean);
  const body = {
    ...(form.types.trim() !== was.types ? { contentTypes: form.types.trim() ? form.types.split(",").map(t => t.trim()).filter(Boolean) : null } : {}),
    ...(form.max.trim() !== was.max ? { maxBytes: form.max.trim() || null } : {}),
    ...(dirs.join("\n") !== was.dirs.join("\n") ? { hostDirs: dirs } : {}),
  };
  return Object.keys(body).length ? body : null;
}

/** The folders that saving this opens to devices: added ones, while uploads are on. */
export const opensFolders = (before: UploadLimits, body: { hostDirs?: string[] } | null, uploadsOn: boolean) =>
  uploadsOn ? (body?.hostDirs ?? []).filter(d => !before.hostDirs.includes(d)) : [];

/** The folders of the machine that devices take files out of over these transports. */
export const openFolders = (listeners: Pick<HttpListener, "name" | "flags" | "uploadLimits">[], via: string[]) =>
  [...new Set(listeners.filter(l => via.includes(l.name) && l.flags.uploads).flatMap(l => l.uploadLimits?.hostDirs ?? []))];

const sameNames = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));
export type AccessForm = { profiles: string[]; publicUrl: string };
/**
 * Only what was changed since the form was opened, or null. `rech listener` may have changed the rest meanwhile, and
 * sending it would put the old values back.
 */
export function accessBody(before: AccessForm, form: AccessForm): Partial<{ profiles: string[]; publicUrl: string | null }> | null {
  const body = {
    ...(sameNames(before.profiles, form.profiles) ? {} : { profiles: form.profiles }),
    ...(before.publicUrl === form.publicUrl.trim() ? {} : { publicUrl: form.publicUrl.trim() || null }),
  };
  return Object.keys(body).length ? body : null;
}

export type AdminLinkForm = { label: string; expires: string | null; ttl: string | null; webrtc: boolean; signal: string; listen: string; port: string; publicUrl: string };
export const adminLinkReady = (f: AdminLinkForm) => !!f.expires && f.ttl !== null;
export function adminLinkBody(f: AdminLinkForm) {
  return {
    label: f.label.trim() || undefined, expires: f.expires, inviteTtl: f.ttl || undefined,
    webrtc: f.webrtc ? f.signal.trim() || true : undefined,
    listen: f.listen || undefined, port: f.port.trim() || undefined, publicUrl: f.publicUrl.trim() || undefined,
  };
}
