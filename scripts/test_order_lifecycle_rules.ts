import assert from 'node:assert/strict';
import {
  canCancel,
  canTransition,
  isShippingEligible,
} from '../src/utils/orderLifecycle';
import {
  canTransitionReturn,
  isActiveReturnStatus,
  shouldRestoreReturnStock,
} from '../src/repositories/returnRepository';
import {
  isEligibleDeliveredOrder,
} from '../src/services/returnService';
import { isCapturedOnlinePayment, isOnlineOrder, validateCapturedPaymentForRefund, validateShippingInput } from '../src/repositories/orderLifecycleRepository';
import { validateGatewayCompletion } from '../src/repositories/refundRepository';
function expectStatusCode(fn: () => unknown, statusCode: number): void {
  assert.throws(fn, (error: any) => error?.statusCode === statusCode);
}

for (const status of ['Pending']) assert.equal(canCancel(status), true);
for (const status of ['Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled']) {
  assert.equal(canCancel(status), false);
}

assert.equal(canTransition('Pending', 'Confirmed'), true);
assert.equal(canTransition('Pending', 'Delivered'), false);
assert.equal(canTransition('Delivered', 'Processing'), false);
assert.equal(isShippingEligible('Confirmed'), true);
assert.equal(isShippingEligible('Processing'), true);
assert.equal(isShippingEligible('Cancelled'), false);assert.equal(isOnlineOrder({ order_reference: 'TGP-100', payment_status: 'Paid' }), true);
assert.equal(isOnlineOrder({ order_reference: 'TGP-OFF-100', payment_status: 'Paid' }), false);
assert.equal(isOnlineOrder({ order_reference: 'TGP-100', payment_status: 'Pending' }), false);
assert.equal(isCapturedOnlinePayment({ order_id: 10, payment_status: 'SUCCESS' }, { id: 10, order_reference: 'TGP-100' }), true);
assert.equal(isCapturedOnlinePayment({ order_id: 11, payment_status: 'SUCCESS' }, { id: 10, order_reference: 'TGP-100' }), false);
assert.equal(isCapturedOnlinePayment({ order_reference: 'TGP-OFF-100', payment_status: 'PAID' }, { id: 10, order_reference: 'TGP-OFF-100' }), false);
assert.deepEqual(validateShippingInput({ courierName: 'Courier', trackingNumber: 'TRK-1', trackingUrl: 'https://carrier.example/track/TRK-1', estimatedDeliveryDate: '2099-12-31' }), {
  courierName: 'Courier', trackingNumber: 'TRK-1', trackingUrl: 'https://carrier.example/track/TRK-1', estimatedDeliveryDate: '2099-12-31'
});
expectStatusCode(() => validateShippingInput({ courierName: 'Courier', trackingNumber: 'TRK-1', trackingUrl: 'javascript:alert(1)' }), 400);
expectStatusCode(() => validateShippingInput({ courierName: 'Courier', trackingNumber: 'TRK-1', estimatedDeliveryDate: '2024-02-30' }), 400);

assert.equal(isEligibleDeliveredOrder({ order_status: 'Delivered', delivered_at: '2000-01-01' }), true);
assert.equal(isEligibleDeliveredOrder({ order_status: 'Processing' }), false);

assert.equal(canTransitionReturn('Requested', 'Approved'), true);
assert.equal(canTransitionReturn('Requested', 'Received'), false);
assert.equal(canTransitionReturn('Approved', 'Received'), true);
assert.equal(canTransitionReturn('Received', 'Completed'), true);
assert.equal(canTransitionReturn('Completed', 'Received'), false);
assert.equal(shouldRestoreReturnStock('Requested', 'Approved'), false);
assert.equal(shouldRestoreReturnStock('Approved', 'Received'), true);
assert.equal(shouldRestoreReturnStock('Received', 'Completed'), false);

assert.equal(isActiveReturnStatus('Requested'), true);
assert.equal(isActiveReturnStatus('Rejected'), false);
assert.equal(isActiveReturnStatus('Completed'), false);

expectStatusCode(() => validateCapturedPaymentForRefund(null, 100), 409);
expectStatusCode(() => validateCapturedPaymentForRefund({ payment_status: 'FAILED', amount: 100 }, 50), 409);
expectStatusCode(() => validateCapturedPaymentForRefund({ payment_status: 'SUCCESS', amount: 100 }, 101), 409);
assert.equal(validateCapturedPaymentForRefund({ payment_status: 'SUCCESS', amount: 100 }, 100), 100);

expectStatusCode(() => validateGatewayCompletion('Completed', false, 'request-1', 'gateway-1'), 503);
expectStatusCode(() => validateGatewayCompletion('Completed', true, 'request-1', 'gateway-1'), 503);
expectStatusCode(() => validateGatewayCompletion('Failed', false, 'request-1', 'gateway-1'), 400);
validateGatewayCompletion('Failed', false, 'request-1', 'gateway-1', 'Gateway rejected refund.');

console.log('Order lifecycle rule tests passed.');
