// Airbnb's search map is the page's own Google Maps instance, out of a content
// script's reach. This MAIN-world script pins the extra listing whose card the
// cursor is on: airbnb-search-extra.ts sends 'ts-air-pin' with JSON
// { lat, lng, label }, or null to clear it.
type LatLng = { lat: number; lng: number };

type Marker = HTMLElement & { map: unknown };

type MarkerClass = new (options: { map: unknown; position: LatLng; content: HTMLElement; zIndex: number }) => Marker;

let pin: Marker | null = null;

document.addEventListener('ts-air-pin', (event) => {
  const detail = event instanceof CustomEvent ? String(event.detail ?? '') : '';

  if (pin) pin.map = null;
  pin = null;
  // SAFETY: Airbnb's own markers are Google's <gmp-advanced-marker>, whose `map` is
  // the search map; ours lack their attribute. A missing map ends the call below.
  const map = (document.querySelector('gmp-advanced-marker[data-abnb-advanced-marker]') as Marker | null)?.map;
  // SAFETY: Google's marker library, loaded by the page; undefined until it is.
  const AdvancedMarker = (window as { google?: { maps?: { marker?: { AdvancedMarkerElement?: MarkerClass } } } }).google?.maps?.marker?.AdvancedMarkerElement;

  if (!detail || !map || !AdvancedMarker) return;
  // SAFETY: only airbnb-search-extra.ts sends this event, with this shape.
  const { lat, lng, label } = JSON.parse(detail) as LatLng & { label: string };
  // Airbnb's selected pill: dark, centred on the spot (Google anchors at bottom centre).
  const content = document.createElement('div');
  content.textContent = label;
  content.style.cssText = 'height: 28px; padding: 0 8px; display: flex; align-items: center; border-radius: 28px; background: #222; color: #fff; font: 700 14px/18px var(--typography-font-family-cereal-font-family, sans-serif); white-space: nowrap; box-shadow: 0 2px 4px rgb(0 0 0 / 0.18), 0 0 0 1px rgb(0 0 0 / 0.08); transform: translateY(50%) scale(1.077);';
  pin = new AdvancedMarker({ map, position: { lat, lng }, content, zIndex: 9999 });
});
