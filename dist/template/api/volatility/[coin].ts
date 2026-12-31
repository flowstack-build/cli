import { fetchCandles, HOUR } from '../../src/hyperliquid';

type RouteRequest = Request & { params: Record<string, string> };

/** GET /api/volatility/BTC: how far the price has moved over the last 24 hours. */
export default async function volatility(request: RouteRequest): Promise<Response> {
  const { coin } = request.params;
  if (!/^[A-Za-z0-9]{1,20}$/.test(coin)) {
    return Response.json({ error: 'Use a Hyperliquid market name, such as BTC.' }, { status: 400 });
  }
  try {
    const candles = await fetchCandles(coin, '1h', Date.now() - 24 * HOUR);
    if (candles.length < 2) return Response.json({ error: `Not enough price history for ${coin}.` }, { status: 404 });
    const high = Math.max(...candles.map(candle => candle.high));
    const low = Math.min(...candles.map(candle => candle.low));
    const moves = candles.map(candle => Math.abs(candle.close / candle.open - 1));
    return Response.json({
      coin,
      high,
      low,
      rangePct: (high / low - 1) * 100,
      averageHourlyMovePct: (moves.reduce((sum, move) => sum + move, 0) / moves.length) * 100,
    }, { headers: { 'Cache-Control': 'public, max-age=60' } });
  } catch (error) {
    console.error(error);
    return Response.json({ error: error instanceof Error ? error.message : 'Hyperliquid request failed.' }, { status: 502 });
  }
}
