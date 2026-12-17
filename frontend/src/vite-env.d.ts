/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  // Style of the vector basemap; defaults to OpenFreeMap's dark style.
  readonly VITE_MAP_STYLE_URL?: string;
}
