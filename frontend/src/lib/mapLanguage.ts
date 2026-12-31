import type { ExpressionSpecification, Map as MapLibreMap } from "maplibre-gl";
import type { SupportedLanguage } from "../i18n";

// The tile fields a label's text-field reads, in either way of writing it:
// "{name:latin} {ref}" or ["get", "name_en"].
function fieldsRead(textField: unknown): string[] {
  if (typeof textField === "string") return [...textField.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  if (Array.isArray(textField)) {
    if ((textField[0] === "get" || textField[0] === "has") && typeof textField[1] === "string") return [textField[1]];
    return textField.flatMap((part) => (Array.isArray(part) ? fieldsRead(part) : []));
  }
  // Zoom functions, { stops: [[zoom, text], ...] }.
  const stops = (textField as { stops?: [number, unknown][] } | null | undefined)?.stops;
  return stops ? stops.flatMap(([, text]) => fieldsRead(text)) : [];
}

// A label that shows a name and nothing else. Road numbers, house numbers and
// the like say the same in every language and keep what the style gives them.
function showsOnlyName(textField: unknown): boolean {
  const fields = fieldsRead(textField);
  return fields.length > 0 && fields.every((field) => /^name([:_]|$)/.test(field));
}

// The name in the given language, else as written on the spot. OpenMapTiles
// has it twice: name_de is filled up with the local name where there is no
// translation, name:de is the bare OpenStreetMap tag and now and then holds
// nonsense that name_de doesn't, so name_de comes first. Not so where the local
// name isn't in Latin script: there name_de can be in that script too, so the
// tag or the Latin spelling leads, and the local one, which is what the signs
// say, follows it.
function nameIn(language: SupportedLanguage, separator: string): ExpressionSpecification {
  const filled = `name_${language}`;
  const tagged = `name:${language}`;
  return [
    "case",
    ["all", ["has", "name:nonlatin"], ["any", ["has", tagged], ["has", "name:latin"]]],
    ["concat", ["coalesce", ["get", tagged], ["get", "name:latin"]], separator, ["get", "name:nonlatin"]],
    ["coalesce", ["get", filled], ["get", tagged], ["get", "name:latin"], ["get", "name"]],
  ];
}

// Puts the basemap's place, street and water names into the language of the
// interface. Works on the loaded style, whichever one is configured, and can
// be called again when the language changes.
export function setMapLanguage(map: MapLibreMap, language: SupportedLanguage): void {
  for (const layer of map.getStyle()?.layers ?? []) {
    if (layer.type !== "symbol" || !showsOnlyName(layer.layout?.["text-field"])) continue;
    // A label along a line has room for one row only.
    const alongLine = (layer.layout?.["symbol-placement"] ?? "point") !== "point";
    map.setLayoutProperty(layer.id, "text-field", nameIn(language, alongLine ? " " : "\n"));
  }
}
