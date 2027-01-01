import { api } from "./music-ui.js";

export async function connectSdk(name, onDevice, onError) {
  if (!window.Spotify?.Player) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(reject, 8000);
      window.onSpotifyWebPlaybackSDKReady = () => { clearTimeout(timer); resolve(); };
      const script = document.createElement("script");
      script.src = "https://sdk.scdn.co/spotify-player.js";
      script.onerror = () => { clearTimeout(timer); reject(); };
      document.head.append(script);
    });
  }
  const player = new window.Spotify.Player({
    name,
    getOAuthToken: callback => {
      void api("/api/token").then(result => callback(result.accessToken)).catch(error => onError(error.message));
    },
    volume: 0.5,
  });
  player.addListener("ready", event => onDevice(event.device_id));
  player.addListener("not_ready", () => onDevice(null));
  for (const type of ["initialization_error", "authentication_error", "account_error", "playback_error"]) {
    player.addListener(type, event => onError(event.message));
  }
  if (!await player.connect()) throw new Error("Spotify Web Playback is unavailable.");
  return player;
}
