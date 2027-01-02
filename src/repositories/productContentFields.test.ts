import assert from 'node:assert/strict';
import pool from '../config/db';
import { mapAdminProductRow, mapProductRow, ProductRepository } from './productRepository';

async function runProductContentTests() {
  const originalQuery = pool.query;

  try {
    // 1. Backward compatibility: existing product row without short_description or whats_inside
    const legacyRow = {
      id: 1,
      slug: 'classic-journal',
      name: 'Classic Journal',
      subtitle: 'First Edition',
      price: 599,
      description: 'Full journal description',
      image: 'product-1.png',
      images: JSON.stringify(['product-1.png']),
      stock_quantity: 12,
      category: 'Journals',
      features: JSON.stringify(['160 GSM cream paper']),
      is_active: 1,
      created_at: '2026-01-01T00:00:00.000Z'
    };

    const mappedLegacyPublic = mapProductRow(legacyRow);
    assert.equal(mappedLegacyPublic.short_description, undefined);
    assert.deepEqual(mappedLegacyPublic.whats_inside, []);
    assert.equal(mappedLegacyPublic.description, 'Full journal description');
    assert.deepEqual(mappedLegacyPublic.features, ['160 GSM cream paper']);

    const mappedLegacyAdmin = mapAdminProductRow(legacyRow);
    assert.equal(mappedLegacyAdmin.short_description, '');
    assert.deepEqual(mappedLegacyAdmin.whats_inside, []);

    // 2. Product row with all 4 independent content fields
    const fullRow = {
      ...legacyRow,
      id: 2,
      slug: 'gratitude-kit',
      name: 'Gratitude Kit',
      short_description: 'A mindful daily companion for clarity and calm.',
      whats_inside: JSON.stringify(['1 Hardbound Journal', '1 Brass Pen', '2 Bookmark Cards'])
    };

    const mappedFullPublic = mapProductRow(fullRow);
    assert.equal(mappedFullPublic.short_description, 'A mindful daily companion for clarity and calm.');
    assert.deepEqual(mappedFullPublic.whats_inside, ['1 Hardbound Journal', '1 Brass Pen', '2 Bookmark Cards']);
    assert.equal(mappedFullPublic.description, 'Full journal description');
    assert.deepEqual(mappedFullPublic.features, ['160 GSM cream paper']);

    // 3. ProductRepository.createProduct & updateProduct persist short_description and whats_inside independently
    const capturedQueries: Array<{ sql: string; params: any[] }> = [];
    let storedRow: any = { ...fullRow, id: 55 };

    (pool as any).query = async (sql: string, params: any[] = []) => {
      const s = String(sql).trim();
      capturedQueries.push({ sql: s, params });
      if (s.startsWith('SELECT id FROM categories')) {
        return [[{ id: 1 }]];
      }
      if (s.startsWith('INSERT INTO products')) {
        return [{ insertId: 55, affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE products SET')) {
        storedRow = {
          ...storedRow,
          short_description: null,
          whats_inside: JSON.stringify(['Updated Pen', 'Sticker Sheet'])
        };
        return [{ affectedRows: 1 }];
      }
      if (s.includes('FROM products p') && s.includes('WHERE p.id = ?')) {
        return [[storedRow]];
      }
      return [[]];
    };

    const created = await ProductRepository.createProduct({
      name: 'Gratitude Kit',
      slug: 'gratitude-kit',
      short_description: 'A mindful daily companion for clarity and calm.',
      description: 'Full journal description',
      price: 649,
      stock_quantity: 10,
      features: ['160 GSM cream paper'],
      whats_inside: ['1 Hardbound Journal', '1 Brass Pen', '2 Bookmark Cards']
    });

    const insertCall = capturedQueries.find((q) => q.sql.startsWith('INSERT INTO products'));
    assert.ok(insertCall, 'Expected INSERT INTO products query');
    assert.ok(insertCall.sql.includes('short_description'));
    assert.ok(insertCall.sql.includes('whats_inside'));
    assert.ok(insertCall.params.includes('A mindful daily companion for clarity and calm.'));
    assert.ok(insertCall.params.includes(JSON.stringify(['1 Hardbound Journal', '1 Brass Pen', '2 Bookmark Cards'])));
    assert.equal(created.short_description, 'A mindful daily companion for clarity and calm.');
    assert.deepEqual(created.whats_inside, ['1 Hardbound Journal', '1 Brass Pen', '2 Bookmark Cards']);

    const updated = await ProductRepository.updateProduct(55, {
      short_description: null,
      whats_inside: ['Updated Pen', 'Sticker Sheet']
    });
    const updateCall = capturedQueries.find((q) => q.sql.startsWith('UPDATE products SET'));
    assert.ok(updateCall, 'Expected UPDATE products query');
    assert.ok(updateCall.sql.includes('short_description = ?'));
    assert.ok(updateCall.sql.includes('whats_inside = ?'));
    assert.equal(updated.short_description, '');
    assert.deepEqual(updated.whats_inside, ['Updated Pen', 'Sticker Sheet']);

    // 4. Structured product_details ({ label, value }[]) & legacy specifications Record compatibility
    const structuredSpecs = [
      { label: 'Size', value: 'A5' },
      { label: 'Pages', value: '160 pages' },
      { label: 'Paper Quality', value: '100 GSM' }
    ];
    const mappedStructured = mapProductRow({
      ...legacyRow,
      specifications: JSON.stringify(structuredSpecs)
    });
    assert.deepEqual(mappedStructured.product_details, structuredSpecs);

    const mappedLegacyRecord = mapProductRow({
      ...legacyRow,
      specifications: JSON.stringify({ Binding: 'Hardcover', Material: 'Premium paper' })
    });
    assert.deepEqual(mappedLegacyRecord.product_details, [
      { label: 'Binding', value: 'Hardcover' },
      { label: 'Material', value: 'Premium paper' }
    ]);

    await ProductRepository.createProduct({
      name: 'Spec Journal',
      slug: 'spec-journal',
      description: 'Desc',
      price: 499,
      stock_quantity: 5,
      product_details: [
        { label: 'Size', value: 'A5' },
        { label: '   ', value: '' },
        { label: 'Pages', value: '160 pages' }
      ]
    });
    const specInsert = capturedQueries.filter((q) => q.sql.startsWith('INSERT INTO products')).pop();
    assert.ok(specInsert?.params.includes(JSON.stringify([{ label: 'Size', value: 'A5' }, { label: 'Pages', value: '160 pages' }])));

    console.log('ALL PRODUCT CONTENT FIELD TESTS PASSED!');
  } finally {
    (pool as any).query = originalQuery;
  }
}

runProductContentTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
