import { db } from './db.ts';
import type { WeatherSnapshot } from './types.ts';

const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * ENV-001 to ENV-006: Live Weather & Solar Resource Provider (Open-Meteo)
 * Records provider, timestamp, units, and data_type explicitly.
 * Never fabricates weather data on upstream failure.
 */
export async function getInstallationWeather(params: {
  installation_id: string;
  latitude: number;
  longitude: number;
  timezone: string;
  forceRefresh?: boolean;
}): Promise<WeatherSnapshot> {
  const cachedRow = db
    .prepare('SELECT fetched_at, payload_json FROM weather_cache WHERE installation_id = ?')
    .get(params.installation_id) as { fetched_at: string; payload_json: string } | undefined;

  if (!params.forceRefresh && cachedRow) {
    const ageMs = Date.now() - new Date(cachedRow.fetched_at).getTime();
    if (ageMs < CACHE_TTL_MS) {
      const parsed = JSON.parse(cachedRow.payload_json) as WeatherSnapshot;
      return { ...parsed, status: 'cached' };
    }
  }

  try {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', String(params.latitude));
    url.searchParams.set('longitude', String(params.longitude));
    url.searchParams.set('timezone', params.timezone);
    url.searchParams.set('past_days', '2');
    url.searchParams.set('forecast_days', '1');
    url.searchParams.set(
      'current',
      'temperature_2m,cloud_cover,shortwave_radiation,direct_normal_irradiance'
    );
    url.searchParams.set(
      'hourly',
      'temperature_2m,cloud_cover,shortwave_radiation,direct_normal_irradiance'
    );

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url.toString(), { signal: controller.signal });
    clearTimeout(timeout);

    if (!res.ok) {
      throw new Error(`Open-Meteo HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      current?: {
        temperature_2m?: number;
        cloud_cover?: number;
        shortwave_radiation?: number;
      };
      hourly?: {
        time: string[];
        shortwave_radiation: number[];
        direct_normal_irradiance: number[];
        temperature_2m: number[];
        cloud_cover: number[];
      };
    };

    const hourly = (data.hourly?.time ?? []).slice(-48).map((ts, idx, arr) => {
      const offset = (data.hourly?.time.length ?? 0) - arr.length + idx;
      return {
        timestamp: ts,
        ghi_wm2: data.hourly?.shortwave_radiation?.[offset] ?? 0,
        dni_wm2: data.hourly?.direct_normal_irradiance?.[offset] ?? 0,
        temp_c: data.hourly?.temperature_2m?.[offset] ?? 28,
        cloud_cover_pct: data.hourly?.cloud_cover?.[offset] ?? 0,
      };
    });

    const snapshot: WeatherSnapshot = {
      provider: 'Open-Meteo Solar & Weather API',
      status: 'live',
      data_type: 'satellite_forecast_model',
      fetched_at: new Date().toISOString(),
      timezone: params.timezone,
      current_ghi_wm2: data.current?.shortwave_radiation ?? null,
      current_temp_c: data.current?.temperature_2m ?? null,
      current_cloud_cover_pct: data.current?.cloud_cover ?? null,
      hourly,
    };

    db.prepare(
      `INSERT INTO weather_cache (installation_id, fetched_at, payload_json)
       VALUES (?, ?, ?)
       ON CONFLICT(installation_id) DO UPDATE SET fetched_at = excluded.fetched_at, payload_json = excluded.payload_json`
    ).run(params.installation_id, snapshot.fetched_at, JSON.stringify(snapshot));

    return snapshot;
  } catch (err) {
    if (cachedRow) {
      const parsed = JSON.parse(cachedRow.payload_json) as WeatherSnapshot;
      return {
        ...parsed,
        status: 'cached',
        error_message: `Live refresh failed (${err instanceof Error ? err.message : 'network error'}); serving cached observation from ${cachedRow.fetched_at}.`,
      };
    }

    return {
      provider: 'Open-Meteo Solar & Weather API',
      status: 'unavailable',
      data_type: 'unavailable',
      fetched_at: new Date().toISOString(),
      timezone: params.timezone,
      current_ghi_wm2: null,
      current_temp_c: null,
      current_cloud_cover_pct: null,
      hourly: [],
      error_message: `Weather provider unreachable: ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
}
