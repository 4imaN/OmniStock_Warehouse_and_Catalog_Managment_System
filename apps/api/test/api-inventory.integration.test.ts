import { describe, expect, it } from 'vitest';
import { createIntegrationHarness, loginAsAdmin, runIntegration } from './helpers/integration.js';

const describeIfIntegration = runIntegration ? describe : describe.skip;

describeIfIntegration('inventory API integration', () => {
  const harness = createIntegrationHarness();

  it('receives quantity into a bin and records the resulting lot', async () => {
    const server = harness.server;
    const { token } = await loginAsAdmin(server);
    const seedResult = await server.db.query<{
      item_id: string;
      warehouse_id: string;
      bin_id: string;
    }>(
      `
        SELECT i.id AS item_id, w.id AS warehouse_id, b.id AS bin_id
        FROM items i
        JOIN lots l ON l.item_id = i.id
        JOIN warehouses w ON w.id = l.warehouse_id
        JOIN zones z ON z.warehouse_id = w.id
        JOIN bins b ON b.zone_id = z.id
        LEFT JOIN (
          SELECT ip2.bin_id, COALESCE(SUM(ip2.quantity * item2.weight_lbs), 0) AS current_load_lbs
          FROM inventory_positions ip2
          JOIN lots l2 ON l2.id = ip2.lot_id
          JOIN items item2 ON item2.id = l2.item_id
          GROUP BY ip2.bin_id
        ) load ON load.bin_id = b.id
        WHERE b.is_active = TRUE
          AND b.temperature_band = i.temperature_band
          AND b.max_length_in >= i.length_in
          AND b.max_width_in >= i.width_in
          AND b.max_height_in >= i.height_in
          AND COALESCE(load.current_load_lbs, 0) + i.weight_lbs <= b.max_load_lbs
        ORDER BY i.created_at ASC
        LIMIT 1
      `
    );

    const seed = seedResult.rows[0];
    const lotCode = `IT-RECV-${Date.now().toString().slice(-6)}`;

    const receiveResponse = await server.inject({
      method: 'POST',
      url: '/api/inventory/receive',
      headers: {
        authorization: `Bearer ${token}`
      },
      payload: {
        itemId: seed.item_id,
        warehouseId: seed.warehouse_id,
        binId: seed.bin_id,
        lotCode,
        quantity: 1
      }
    });

    expect(receiveResponse.statusCode).toBe(200);
    const body = receiveResponse.json() as { success: boolean; lotId: string };
    expect(body.success).toBe(true);

    const lotResult = await server.db.query<{ quantity_on_hand: string }>(
      `SELECT quantity_on_hand FROM lots WHERE id = $1`,
      [body.lotId]
    );
    expect(Number(lotResult.rows[0].quantity_on_hand)).toBe(1);

    const positionResult = await server.db.query<{ quantity: string }>(
      `SELECT quantity FROM inventory_positions WHERE lot_id = $1 AND bin_id = $2`,
      [body.lotId, seed.bin_id]
    );
    expect(Number(positionResult.rows[0].quantity)).toBe(1);

    await server.db.query(`DELETE FROM inventory_transactions WHERE lot_id = $1`, [body.lotId]);
    await server.db.query(`DELETE FROM inventory_positions WHERE lot_id = $1`, [body.lotId]);
    await server.db.query(`DELETE FROM lots WHERE id = $1`, [body.lotId]);
  });

  it('rejects non-positive quantities across receive, move, and pick flows', async () => {
    const server = harness.server;
    const { token } = await loginAsAdmin(server);
    const seedResult = await server.db.query<{
      item_id: string;
      warehouse_id: string;
      lot_id: string;
      source_bin_id: string;
      target_bin_id: string;
    }>(
      `
        SELECT
          i.id AS item_id,
          l.warehouse_id,
          l.id AS lot_id,
          src.bin_id AS source_bin_id,
          target.id AS target_bin_id
        FROM items i
        JOIN lots l ON l.item_id = i.id
        JOIN inventory_positions src ON src.lot_id = l.id
        JOIN bins source_bin ON source_bin.id = src.bin_id
        JOIN zones source_zone ON source_zone.id = source_bin.zone_id
        JOIN bins target ON target.id <> source_bin.id
        JOIN zones target_zone ON target_zone.id = target.zone_id
        WHERE src.quantity > 1
          AND target.is_active = TRUE
          AND source_zone.warehouse_id = l.warehouse_id
          AND target_zone.warehouse_id = l.warehouse_id
          AND target.temperature_band = i.temperature_band
          AND target.max_length_in >= i.length_in
          AND target.max_width_in >= i.width_in
          AND target.max_height_in >= i.height_in
        ORDER BY l.created_at ASC
        LIMIT 1
      `
    );

    const seed = seedResult.rows[0];

    const receiveResponse = await server.inject({
      method: 'POST',
      url: '/api/inventory/receive',
      headers: {
        authorization: `Bearer ${token}`
      },
      payload: {
        itemId: seed.item_id,
        warehouseId: seed.warehouse_id,
        binId: seed.source_bin_id,
        lotCode: `IT-BAD-${Date.now().toString().slice(-6)}`,
        quantity: 0
      }
    });
    expect(receiveResponse.statusCode).toBe(422);

    const moveResponse = await server.inject({
      method: 'POST',
      url: '/api/inventory/move',
      headers: {
        authorization: `Bearer ${token}`
      },
      payload: {
        lotId: seed.lot_id,
        sourceBinId: seed.source_bin_id,
        targetBinId: seed.target_bin_id,
        quantity: -1
      }
    });
    expect(moveResponse.statusCode).toBe(422);

    const pickResponse = await server.inject({
      method: 'POST',
      url: '/api/inventory/pick',
      headers: {
        authorization: `Bearer ${token}`
      },
      payload: {
        lotId: seed.lot_id,
        binId: seed.source_bin_id,
        quantity: 0
      }
    });
    expect(pickResponse.statusCode).toBe(422);
  });
});
