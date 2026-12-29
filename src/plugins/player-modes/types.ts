export interface PlayerModesConfig {
  enabled: boolean;
  /** Hides the top chrome and collapses the player bar to its progress line. */
  cleanMode: boolean;
  /** Turns the track page into a full-width lyrics screen. */
  karaokeMode: boolean;
  /** Also hides the in-app-menu title bar while clean mode is on. */
  cleanHidesTitleBar: boolean;
}
