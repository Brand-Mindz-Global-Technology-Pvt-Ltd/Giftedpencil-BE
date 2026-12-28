import assert from 'node:assert/strict';
import { getInvoiceNumber, getInvoiceSource, getOfflineReference } from '../src/services/invoiceService';

assert.equal(getInvoiceSource('TGP-123-4567'), 'online');
assert.equal(getInvoiceSource('TGP-OFF-ABC-1234'), 'offline');
assert.equal(getInvoiceNumber('TGP-123-4567'), 'TGP-INV-TGP-123-4567');
assert.equal(getInvoiceNumber('TGP-OFF-ABC-1234'), 'TGP-OFF-INV-TGP-OFF-ABC-1234');
assert.notEqual(getInvoiceNumber('TGP-123-4567'), getInvoiceNumber('TGP-123-4568'));
assert.equal(getOfflineReference('same-key'), getOfflineReference('same-key'));
assert.notEqual(getOfflineReference('same-key'), getOfflineReference('other-key'));

console.log('Invoice module pure-function checks passed. No database connection or writes were used.');
