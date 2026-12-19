// Swedish city/postal geocoder + Haversine distance calculator (no API key required)

export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (Number(deg) * Math.PI) / 180;
  const a1 = Number(lat1);
  const o1 = Number(lon1);
  const a2 = Number(lat2);
  const o2 = Number(lon2);
  if ([a1, o1, a2, o2].some((v) => !Number.isFinite(v))) return null;

  const R = 6371;
  const dLat = toRad(a2 - a1);
  const dLon = toRad(o2 - o1);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a1)) * Math.cos(toRad(a2)) * sinLon * sinLon;
  return Math.round(2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

export async function geocodeSwedishLocation(city, postalCode = '') {
  const cleanCity = String(city || '').trim();
  const cleanPostal = String(postalCode || '').trim();
  const query = [cleanPostal, cleanCity].filter(Boolean).join(' ').trim();
  if (!query) return null;

  const tryLookup = async (q) => {
    const params = new URLSearchParams({
      q: `${q}, Sweden`,
      format: 'json',
      limit: '1',
      countrycodes: 'se'
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PlatsSok-AI-Desktop/4.5 (Swedish job search desktop app)'
        },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const arr = await res.json();
      if (!Array.isArray(arr) || !arr.length) return null;
      const lat = Number(arr[0].lat);
      const lon = Number(arr[0].lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      return {
        query: q,
        lat,
        lon,
        label: cleanCity || arr[0].display_name?.split(',')[0] || q
      };
    } catch {
      clearTimeout(timer);
      return null;
    }
  };

  return (await tryLookup(query)) || (cleanCity && cleanPostal ? await tryLookup(cleanCity) : null);
}
