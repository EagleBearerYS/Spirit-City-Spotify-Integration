import type { AppConfig } from "./config.js";
import type { SpotifyRequestClient } from "./nativeImport.js";
import { SpotifyApiError } from "./spotify.js";

type Device = {
  id?: string | null;
  name?: string;
  type?: string;
  is_active?: boolean;
  is_local?: boolean;
  is_restricted?: boolean;
  supports_volume?: boolean;
};

export type Playback = {
  is_playing?: boolean;
  progress_ms?: number;
  shuffle_state?: boolean;
  repeat_state?: string;
  device?: Device & { volume_percent?: number };
  item?: {
    name?: string;
    uri?: string;
    artists?: Array<{ name?: string }>;
    album?: { name?: string; images?: Array<{ url?: string }> };
  } | null;
};

export class InputError extends Error {}
export class DeviceUnavailable extends Error {}
export class VolumeUnavailable extends Error {}

function nonnegative(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new InputError("Expected a non-negative number.");
  }
  return Math.round(value);
}

const trackUri = (s: unknown): s is string =>
  typeof s === "string" && /^spotify:track:[a-zA-Z0-9]+$/.test(s);

type Body = Record<string, unknown>;
type ControlOrigin = { source?: string; stamp?: string };
const unixEpochTicks = 621355968000000000n;
const nowTicks = () => BigInt(Date.now()) * 10000n + unixEpochTicks;

// Connect can move playback between two discovery calls. Keep the cached
// directory consistent with the more recent player response, including mute support.
function withPlaybackDevice(devices: Device[], current?: Device) {
  const updated = devices.map(device => current?.id && device.id === current.id
    ? { ...device, ...current, is_active: current.is_active !== false }
    : device.is_active ? { ...device, is_active: false } : device);
  if (current?.id && current.is_active !== false && !updated.some(d => d.id === current.id))
    updated.push({ ...current, is_active: true });
  return updated;
}

export function buildPlayBody(body: Body): Body {
  const { contextUri, offsetUri, offsetPosition, uris, positionMs } = body;
  const data: Body = {};
  if (contextUri !== undefined) {
    if (typeof contextUri !== "string" || !/^spotify:(playlist|album|artist):[a-zA-Z0-9]+$/.test(contextUri) || uris !== undefined)
      throw new InputError("Use a Spotify context or an ordered track list.");
    data.context_uri = contextUri;
  }
  if (uris !== undefined) {
    if (!Array.isArray(uris) || !uris.length || !uris.every(trackUri)) throw new InputError("Invalid track list.");
    data.uris = uris.slice(0, 100);
  }
  if (offsetUri !== undefined || offsetPosition !== undefined) {
    if (!contextUri || String(contextUri).startsWith("spotify:artist:") || (offsetUri !== undefined && offsetPosition !== undefined))
      throw new InputError("An offset requires a playlist or album.");
    if (offsetUri !== undefined && !trackUri(offsetUri)) throw new InputError("Invalid track offset.");
    data.offset = offsetUri ? { uri: offsetUri } : { position: nonnegative(offsetPosition) };
  }
  if (positionMs !== undefined) data.position_ms = nonnegative(positionMs);
  return data;
}

// Shared by the game and the browser. Cache discovery separately from playback state:
// a row click should send one play request, without a chain of status and device lookups.
export class PlaybackService {
  private devices?: { until: number; value: Promise<Device[]>; items?: Device[] };
  private state?: { until: number; value: Promise<Playback | null> };
  private active?: { until: number; device: Device };
  private readOrder = 0;
  private latestObservation = 0;
  private preferred = "";
  private serial: Promise<unknown> = Promise.resolve();
  private levels: Promise<unknown> = Promise.resolve();
  private receiver = 0;
  private receiverSince = 0n;
  private lifetime = new AbortController();
  private knownShuffle?: { device: string; state: boolean; until: number };
  private externalAction = 0n;
  private externalVolume = 0n;
  private session = 0;

  constructor(private spotify: SpotifyRequestClient, private config: AppConfig) {}

  reset() {
    ++this.session;
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.serial = this.levels = Promise.resolve();
    // The watcher can outlive an account. A previous session's save, even
    // one retried after login, must never start or mute the new account.
    this.externalAction = this.externalVolume = this.receiverSince = nowTicks();
    this.devices = this.state = this.knownShuffle = this.active = undefined;
    this.preferred = "";
  }

  listDevices(refresh = false): Promise<Device[]> {
    if (!refresh && this.devices && this.devices.until > Date.now()) return this.devices.value;
    const order = ++this.readOrder;
    const session = this.session;
    const value: Promise<Device[]> = this.spotify.request<{ devices?: Device[] }>("/me/player/devices")
      .then(({data}) => {
        // A command may still be awaiting an older lookup when the picker
        // explicitly refreshes. Resolve it from the same directory as the UI.
        if (this.devices?.value !== value)
          return session === this.session ? this.devices?.value ?? [] : [];
        const pc = process.env.COMPUTERNAME?.trim().toLowerCase();
        let devices = (data?.devices ?? []).map(d =>
          pc && d.type === "Computer" && d.name?.trim().toLowerCase() === pc
            ? { ...d, is_local: true } : d);
        // A slow discovery can have started before a newer status request.
        if (order < this.latestObservation) devices = withPlaybackDevice(devices, this.active?.device);
        else {
          this.latestObservation = order;
          const active = this.active;
          const match = active && devices.find(d => d.id === active.device.id && d.is_active && !d.is_restricted);
          this.active = active && match ? { ...active, device: { ...active.device, ...match } } : undefined;
        }
        if (!devices.length) this.devices = undefined;
        else this.devices.items = devices;
        return devices;
      })
      .catch(error => { if (this.devices?.value === value) this.devices = undefined; throw error; });
    this.devices = { value, until: Date.now() + 45_000 };
    return value;
  }

  status(): Promise<Playback | null> {
    if (this.state && this.state.until > Date.now()) return this.state.value;
    return this.readPlayback();
  }

  private readPlayback(signal?: AbortSignal): Promise<Playback | null> {
    const order = ++this.readOrder;
    const value = this.spotify.request<Playback>("/me/player", { signal })
      .then(({data}) => {
        if (this.state?.value === value && order > this.latestObservation) {
          this.latestObservation = order;
          const device = data?.device;
          this.active = device?.id && device.is_active !== false && !device.is_restricted
            ? { device, until: Date.now() + 10_000 } : undefined;
          if (this.devices?.items) {
            this.devices.items = withPlaybackDevice(this.devices.items, device);
            this.devices.value = Promise.resolve(this.devices.items);
          }
          if (device?.id && typeof data?.shuffle_state === "boolean")
            this.knownShuffle = { device: device.id, state: data.shuffle_state, until: Date.now() + 5000 };
        }
        return data;
      })
      .catch(error => { if (this.state?.value === value) this.state = undefined; throw error; });
    this.state = { value, until: Date.now() + 750 };
    return value;
  }

  async select(id: unknown, transfer = false, signal = this.lifetime.signal, intent = nowTicks()) {
    if (typeof id !== "string" || typeof transfer !== "boolean")
      throw new InputError("Choose an available playback device.");
    const devices = id ? await this.listDevices() : [];
    signal.throwIfAborted();
    const next = devices.find(d => d.id === id && !d.is_restricted);
    if (id && !next) throw new DeviceUnavailable("Open Spotify on that device and refresh the device list.");
    let transferred = false;
    if (transfer && id) {
      // A phone can start playing between discovery and the click, even when
      // the list says this PC is already active. Read the live source once.
      // An iPhone -> Windows handoff can arrive paused with play:false.
      const handoff = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      try {
        const live = await this.readPlayback(handoff);
        handoff.throwIfAborted();
        // The source may have disconnected or already moved while the picker was open.
        if (live?.device?.id && live.device.is_active !== false && live.device.id !== id) {
          await this.spotify.request("/me/player", {
            method: "PUT", body: JSON.stringify({ device_ids: [id], play: live.is_playing === true }),
            signal: handoff,
          });
          handoff.throwIfAborted();
          transferred = true;
          this.devices = this.state = this.active = this.knownShuffle = undefined;
        }
      } catch (error) {
        if (!signal.aborted) this.devices = this.state = this.active = this.knownShuffle = undefined;
        if (error instanceof SpotifyApiError && [403, 404].includes(error.status))
          throw new DeviceUnavailable(error.status === 403
            ? "Spotify can’t switch devices during this playback. Try again with another song."
            : "Spotify lost the device. Open Spotify there and refresh devices.");
        throw error;
      }
    }
    this.commitReceiver(id, transferred, intent);
    return { ok: true, selectedId: id, deviceId: id, transferred };
  }

  private commitReceiver(id: string, transferred: boolean, intent: bigint) {
    if (id !== this.preferred || transferred) {
      ++this.receiver;
      this.receiverSince = intent;
    }
    this.preferred = id;
  }

  get selectedId() { return this.preferred; }

  private async target(explicit?: unknown): Promise<string> {
    if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
    const mode = this.config.spotifyPlaybackMode;
    const isSdk = (d: Device) => d.name?.trim().toLowerCase() === this.config.spotifyDeviceName.toLowerCase();
    // The game's normal four-second status checks already identify an active device.
    // A click late in a song needn't wait for the 45-second device discovery cache to refill.
    const recent = this.active && this.active.until > Date.now() ? this.active.device : null;
    if (recent?.id && (this.preferred ? recent.id === this.preferred :
        mode === "remote" ? !isSdk(recent) : isSdk(recent))) return recent.id;
    const usable = (await this.listDevices()).filter(d => d.id && !d.is_restricted);
    const sdk = usable.filter(isSdk);
    const remote = usable.filter(d => !sdk.includes(d));
    const active = (list: Device[]) => list.find(d => d.is_active) ?? list[0];
    const connect = remote.find(d => d.is_active) ?? remote.find(d => d.is_local) ??
      remote.find(d => d.type === "Computer") ?? remote.find(d => d.type === "Smartphone");
    const preferred = usable.find(d => d.id === this.preferred);
    if (this.preferred && !preferred)
      throw new DeviceUnavailable("Your selected device is offline. Choose a different device in Spirit Sync.");
    const target = preferred ?? (mode === "device" ? active(sdk) :
      mode === "auto" ? active(sdk) ?? connect : connect);
    if (!target?.id) throw new DeviceUnavailable("Open Spotify Desktop or choose a device in Spirit Sync.");
    return target.id;
  }

  command(name: string, body: Body, signal?: AbortSignal, origin: ControlOrigin = {}) {
    const session = this.session;
    const receiver = this.receiver;
    const volume = name === "volume";
    const lifetime = this.lifetime.signal;
    const intent = nowTicks();
    const stamp = origin.source === "native" && origin.stamp && /^\d{1,19}$/.test(origin.stamp)
      ? BigInt(origin.stamp) : undefined;
    // The watcher has six seconds for the entire command, including time in
    // this queue. Leave time to acknowledge an accepted play without shuffle.
    const deadline = origin.source === "native" ? performance.now() + 5100 : Infinity;
    // Volume changes stay in order and follow any pending device selection
    // or play request. Pause and skip can pass a slow slider acknowledgement.
    const after = volume || name === "transfer" || name === "device" ? Promise.all([this.serial, this.levels]) : this.serial;
    const stale = () => {
      // Check ownership inside the command queue. Even a native poll that arrived while a
      // web selection was in flight must not undo it. A fresh save or a decode retakes control.
      // Web and Custom each have an independent slider. A delayed retry may
      // not undo the newer choice, and changing volume must not pause a song.
      if (this.session !== session || (stamp !== undefined && stamp <= this.externalAction)) return true;
      // A deliberate native mute just after clicking Switch should reach the
      // new output. An earlier gesture or a pending web slider belongs to the old one.
      return volume && (stamp === undefined ? this.receiver !== receiver :
        stamp <= this.externalVolume || stamp <= this.receiverSince);
    };
    const run = after.then(async () => {
      if (stale()) return { ok: true, ignored: true };
      const combined = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
      const result = await this.send(name, body, combined, stale, intent, deadline);
      combined.throwIfAborted();
      if ("ignored" in result && result.ignored) return result;
      if (origin.source === "ingame" && volume)
        this.externalVolume = intent;
      if (origin.source === "ingame" && (["play", "pause", "next", "previous", "transfer"].includes(name)
          || (name === "device" && "transferred" in result && result.transferred)))
        this.externalAction = intent;
      return result;
    });
    if (volume) this.levels = run.catch(() => undefined);
    else this.serial = run.catch(() => undefined);
    return run;
  }

  private async send(name: string, body: Body, signal: AbortSignal, stale: () => boolean, intent: bigint, deadline: number) {
    signal.throwIfAborted();
    if (name === "device") {
      if (body.transfer !== undefined && typeof body.transfer !== "boolean")
        throw new InputError("Invalid device transfer.");
      return this.select(body.deviceId, body.transfer === true, signal, intent);
    }
    const send = (url: string, method = "PUT", data?: Body, timeoutMs = 5000) => {
      signal.throwIfAborted();
      this.state = undefined;
      return this.spotify.request(url, {
        method,
        ...(data && Object.keys(data).length ? { body: JSON.stringify(data) } : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
    };
    if (name === "transfer") {
      if (typeof body.deviceId !== "string" || !body.deviceId.trim()) throw new InputError("deviceId is required.");
      await send("/me/player", "PUT", { device_ids: [body.deviceId], play: body.play === true });
      signal.throwIfAborted();
      this.devices = this.state = this.active = this.knownShuffle = undefined;
      // A direct Connect transfer moves an explicit preference with it.
      // Automatic continues following Spotify even after another handoff.
      this.commitReceiver(this.preferred ? body.deviceId : "", true, intent);
      return { ok: true, deviceId: body.deviceId };
    }

    const play = name === "play" ? buildPlayBody(body) : undefined;
    let target = await this.target(body.deviceId);
    const url = (command: string, params: Record<string,string> = {}) =>
      "/me/player/" + command + "?" + new URLSearchParams({ ...params, device_id: target });
    const shuffle = async (value: boolean, timeoutMs?: number) => {
      await send(url("shuffle", { state: String(value) }), "PUT", undefined, timeoutMs);
      this.knownShuffle = { device: target, state: value, until: Date.now() + 5000 };
    };

    try {
      if (play) {
        const targeted = Object.keys(play).length > 0;
        let transferred = false;
        try {
          await send(url("play"), "PUT", play);
        } catch (error) {
          // Only an unavailable device warrants a transfer. Never replay a rejected, timed
          // out or rate-limited command against another device.
          if (!(error instanceof SpotifyApiError) || error.status !== 404) throw error;
          this.devices = this.active = undefined;
          target = await this.target(body.deviceId);
          await send("/me/player", "PUT", { device_ids: [target], play: !targeted });
          if (targeted) await send(url("play"), "PUT", play);
          transferred = true;
        }
        let shuffleApplied = true;
        if (typeof body.shuffle === "boolean" &&
          !(this.knownShuffle?.device === target && this.knownShuffle.state === body.shuffle
            && this.knownShuffle.until > Date.now())) {
          // Once play succeeds, an optional shuffle failure must never restart the row.
          const remaining = Math.floor(deadline - performance.now());
          if (remaining < 200) shuffleApplied = false;
          else {
            try { await shuffle(body.shuffle, Math.min(1500, remaining)); } catch { shuffleApplied = false; }
          }
        }
        return { ok: true, deviceId: target, targeted, transferred, shuffleApplied };
      }

      switch (name) {
        case "pause": await send(url(name)); break;
        case "next": case "previous": await send(url(name), "POST"); break;
        case "shuffle":
          if (typeof body.state !== "boolean") throw new InputError("Invalid shuffle setting.");
          await shuffle(body.state);
          break;
        case "repeat":
          if (body.state !== "track" && body.state !== "context" && body.state !== "off")
            throw new InputError("Invalid repeat setting.");
          await send(url(name, { state: body.state }));
          break;
        case "volume": {
          const volume = Math.min(100, nonnegative(body.volume));
          const active = this.active && this.active.until > Date.now() && this.active.device.id === target
            ? this.active.device : undefined;
          const supported = active?.supports_volume ??
            (this.devices && this.devices.until > Date.now()
              ? (await this.devices.value).find(device => device.id === target)?.supports_volume : undefined);
          if (stale()) return { ok: true, ignored: true };
          if (supported === false)
            throw new VolumeUnavailable("This device controls its own volume. Use its volume buttons or choose another device.");
          await send(url(name, { volume_percent: String(volume) }));
          break;
        }
        case "seek":
          await send(url(name, { position_ms: String(nonnegative(body.positionMs)) }));
          break;
        default: throw new InputError("Unknown playback action.");
      }
      return { ok: true, deviceId: target };
    } catch (error) {
      if (error instanceof SpotifyApiError && error.status === 404) {
        this.devices = this.active = undefined;
        if (name === "volume") throw new DeviceUnavailable("Open Spotify on the selected device to change its volume.");
      }
      throw error;
    } finally {
      this.state = undefined;
    }
  }
}
