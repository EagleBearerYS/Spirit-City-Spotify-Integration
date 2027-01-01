import { $, api, artwork, clock } from "./music-ui.js";
import { VolumeControl } from "./volume.js";
import { linkToSpotify } from "./spotify-links.js";

function setLabel(button, text) {
  button.title = text;
  button.setAttribute("aria-label", text);
}

function control(id, label, blocked) {
  const button = $(id);
  button.disabled = !!blocked;
  setLabel(button, blocked ? label + " unavailable for this playback" : label);
}

function updateRange(range, value) {
  range.value = value;
  range.style.setProperty("--fill", range.value / range.max * 100 + "%");
}

function currentTrack(item) {
  if (!item) return null;
  return {
    title: item.name,
    artist: item.artists?.map(artist => artist.name).join(", ") || item.show?.name,
    uri: item.uri,
    durationMs: item.duration_ms,
    image: item.album?.images?.[1]?.url || item.album?.images?.[0]?.url || item.images?.[0]?.url,
  };
}

export class Transport {
  constructor(onTrack, onStatus, onError) {
    this.onTrack = onTrack;
    this.onStatus = onStatus;
    this.onError = onError;
    this.playing = false;
    this.repeat = "off";
    this.disallows = {};
    this.shuffle = false;
    this.position = 0;
    this.anchor = performance.now();
    this.revision = 0;
    this.pending = 0;
    this.acceptAfter = 0;
    this.volume = new VolumeControl((volume, signal) => this.command("volume", { volume }, signal));

    $("play").onclick = () => this.toggle();
    $("next").onclick = () => this.command("next");
    $("previous").onclick = () => this.command("previous");
    $("shuffle").onclick = () => {
      this.shuffle = !this.shuffle;
      this.draw();
      this.command("shuffle", { state: this.shuffle });
    };
    $("repeat").onclick = () => {
      if (!this.nextRepeat) return;
      this.repeat = this.nextRepeat;
      this.draw();
      this.command("repeat", { state: this.repeat });
    };
    const seek = $("seek");
    seek.oninput = () => {
      if (seek.disabled) return;
      this.scrubbing = true;
      this.drawPosition();
    };
    // CEF may finish a drag with pointerup alone. A browser that also
    // dispatches change must still send only one seek command.
    seek.onchange = seek.onpointerup = () => {
      if (!this.scrubbing || seek.disabled) return;
      this.scrubbing = false;
      this.setPosition(Number(seek.value));
      this.command("seek", { positionMs: this.position });
    };
    seek.onblur = seek.onpointercancel = () => {
      this.scrubbing = false;
      this.drawPosition();
    };
    this.draw();
    window.setInterval(() => {
      if (this.playing && !this.scrubbing && !document.hidden) this.drawPosition();
    }, 300);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.schedule(0);
    });
  }

  // A play request starts immediately. Older polls and superseded row clicks have
  // no authority to repaint the transport, even when responses arrive out of order.
  play(track, body) {
    if (this.disallows.interrupting_playback) return;
    this.selecting?.abort();
    this.selecting = new AbortController();
    this.context = body.contextUri;
    if (track) this.setTrack(track);
    this.playing = true;
    this.setPosition(0);
    this.draw();
    this.command("play", body, this.selecting.signal);
  }

  toggle() {
    if (this.toggleBlocked) return;
    this.setPosition(this.elapsed());
    this.playing = !this.playing;
    this.draw();
    this.command(this.playing ? "play" : "pause");
  }

  async command(name, body = {}, signal) {
    this.activate?.();
    const revision = ++this.revision;
    this.pending++;
    const skip = name === "next" || name === "previous";
    if (skip) $("now").setAttribute("aria-busy", "true");
    clearTimeout(this.timer);
    try {
      const result = await api("/api/player/" + name, { body, signal });
      if (revision === this.revision) {
        if ((["play", "transfer"].includes(name) || (name === "device" && result.transferred))
            && result.deviceId && result.deviceId !== this.playbackDevice) {
          this.playbackDevice = result.deviceId;
          this.disallows = {};
          this.draw();
        }
        this.skippedUri = skip ? this.track?.uri : null;
        this.acceptAfter = performance.now() + (name === "device" && result.transferred ? 2200 : 1200);
        this.expectedDevice = name === "device" && result.transferred ? result.deviceId : undefined;
      }
      return result;
    } catch (error) {
      if (!signal?.aborted && error.name !== "AbortError") {
        this.acceptAfter = 0;
        this.onError(error);
      }
      return { ok: false, error };
    } finally {
      this.pending--;
      if (!this.pending) {
        $("now").removeAttribute("aria-busy");
        this.schedule(skip ? 180 : 410);
      }
    }
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (!document.hidden && this.polling !== false) {
      this.timer = setTimeout(() => this.refresh(), ms);
    }
  }

  async refresh() {
    if (this.pending || document.hidden || this.polling === false) return;
    // A slow status request can still be in flight when a newer command finishes.
    if (this.refreshing) {
      this.schedule(250);
      return;
    }
    const revision = this.revision;
    let delay = this.playing ? 4200 : 6500;
    this.refreshing = true;
    try {
      const status = await api("/api/status");
      if (this.revision !== revision) return;
      if (!status.connected || status.authorizationReady === false) {
        this.onStatus(status);
        if (this.loginPending) delay = 1500;
        return;
      }
      const state = status.playback;
      // Connect can briefly return the old song right after a successful mutation.
      const stale = this.skippedUri ? this.skippedUri === state?.item?.uri
        : Boolean(state?.is_playing) !== this.playing ||
          (this.track?.uri && state?.item?.uri !== this.track.uri);
      if (performance.now() < this.acceptAfter && (stale ||
          (this.expectedDevice && this.expectedDevice !== state?.device?.id))) {
        delay = 500;
        return;
      }
      this.expectedDevice = undefined;
      this.playing = Boolean(state?.is_playing);
      this.playbackDevice = state?.device?.id;
      this.disallows = state?.actions?.disallows || {};
      this.onStatus(status);
      this.context = state?.context?.uri;
      this.shuffle = Boolean(state?.shuffle_state);
      this.repeat = state?.repeat_state || "off";
      this.setTrack(currentTrack(state?.item));
      if (!this.scrubbing) this.setPosition(state?.progress_ms || 0);
      const volumePending = this.volume.observe(state?.device);
      this.draw();
      delay = volumePending ? 650 : this.playing ? 4200 : 6500;
      this.failed = false;
    } catch (error) {
      if (this.revision !== revision) return;
      if (error.inviteRequired) {
        this.onStatus({ connected: true, authorizationReady: false, signInOutcome: "invite" });
      } else if (!this.failed || error.loginRequired) this.onError(error);
      this.failed = true;
      delay = Math.max(this.loginPending && error.loginRequired ? 1500 : 6500, error.retryAfter * 1000 || 0);
    } finally {
      this.refreshing = false;
      if (this.revision === revision && !this.pending) this.schedule(delay);
    }
  }

  setTrack(track) {
    if (this.track?.uri !== track?.uri || !track?.durationMs || this.disallows.seeking) this.scrubbing = false;
    if (track?.uri && this.track?.uri === track.uri) {
      track = { ...track, image: track.image || this.track.image,
        collectionImage: track.collectionImage || this.track.collectionImage };
    }
    if (this.track?.uri !== track?.uri || this.track?.image !== track?.image ||
        this.track?.title !== track?.title || this.track?.artist !== track?.artist) {
      $("nowTitle").textContent = track?.title || "Spotify";
      $("nowArtist").textContent = track?.artist || "Choose a song";
      linkToSpotify($("now"), track?.uri, [track?.title, track?.artist].filter(Boolean).join(" · "));
      const cover = artwork(track?.image, { eager: true, fallback: track?.collectionImage });
      cover.id = "cover";
      $("cover").replaceWith(cover);
    }
    this.track = track;
    $("seek").max = track?.durationMs || 1;
    $("seek").disabled = !track?.durationMs || !!this.disallows.seeking;
    $("seek").title = this.disallows.seeking ? "Seeking unavailable for this playback" : "Song position";
    $("duration").textContent = clock(track?.durationMs);
  }

  setPosition(ms) {
    this.position = ms;
    this.anchor = performance.now();
    this.drawPosition();
  }

  elapsed() {
    const ms = this.position + (this.playing ? performance.now() - this.anchor : 0);
    return Math.min(ms, this.track?.durationMs || 0);
  }

  drawPosition() {
    const ms = this.scrubbing ? Number($("seek").value) : this.elapsed();
    updateRange($("seek"), Math.round(ms));
    $("elapsed").textContent = clock(ms);
    $("seek").setAttribute("aria-valuetext", clock(ms));
  }

  draw() {
    const blocked = this.disallows;
    this.toggleBlocked = !!(this.playing ? blocked.pausing : blocked.resuming);
    control("play", this.playing ? "Pause" : "Play", this.toggleBlocked);
    control("previous", "Previous song", blocked.skipping_prev);
    control("next", "Next song", blocked.skipping_next);
    control("shuffle", "Shuffle", blocked.toggling_shuffle);
    $("play").querySelector("use").setAttribute("href", this.playing ? "#i-pause" : "#i-play");
    $("shuffle").setAttribute("aria-pressed", String(this.shuffle));
    $("repeat").setAttribute("aria-pressed", String(this.repeat !== "off"));
    $("repeat").classList.toggle("one", this.repeat === "track");
    const modes = ["off"];
    if (!blocked.toggling_repeat_context) modes.push("context");
    if (!blocked.toggling_repeat_track) modes.push("track");
    this.nextRepeat = modes.length > 1 && modes.includes(this.repeat)
      ? modes[(modes.indexOf(this.repeat) + 1) % modes.length] : null;
    const label = { off: "Turn off repeat", context: "Repeat playlist", track: "Repeat one song" };
    control("repeat", label[this.nextRepeat] || "Repeat", !this.nextRepeat);
    this.onTrack(this.track?.uri, this.playing, this.context, {
      toggle: this.toggleBlocked, select: !!blocked.interrupting_playback,
    });
  }

  canTransferTo(id) {
    return !this.disallows.transferring_playback || id === this.playbackDevice;
  }
}
