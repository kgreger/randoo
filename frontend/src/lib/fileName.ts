export const FALLBACK_NAME = "randoo-pois";

/** A course name as a file name without its ending: characters that file
 * systems refuse become dashes (see split.file_name in the backend). */
export function fileBaseName(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
      .replace(/^[ .]+|[ .]+$/g, "") || FALLBACK_NAME
  );
}
