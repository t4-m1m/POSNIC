'use strict';
const { normalizeZrDeliveryStatus, statusText } = require('../../../src/helpers/zr-delivery-status');
describe('ZR Express carrier status normalization', () => {
 test.each([
  ['OrderReceived','EN_COURS'],['ReadyToDispatch','EN_COURS'],['InTransit','EN_COURS'],['OutForDelivery','EN_COURS'],
  ['Delivered','LIVRE'],['DeliveredToCustomer','LIVRE'],['Livré','LIVRE'],
  ['PaidOut','ENCAISSE'],['CashCollected','ENCAISSE'],['Encaissé','ENCAISSE'],
  ['Returned','RETOUR'],['ReturnToSender','RETOUR'],['RefusedByCustomer','RETOUR'],
  ['Cancelled','ANNULEE'],['CanceledByCustomer','ANNULEE'],['Annulée par le client','ANNULEE']
 ])('maps %s to %s', (input, expected) => expect(normalizeZrDeliveryStatus(input)).toBe(expected));
 test('reads nested ZR Express workflow state payloads', () => {
  const payload={state:{id:'x',name:'DeliveredToCustomer'}};
  expect(statusText(payload)).toBe('DeliveredToCustomer');
  expect(normalizeZrDeliveryStatus(payload)).toBe('LIVRE');
 });
 test('unknown carrier states stay in progress', () => {
  expect(normalizeZrDeliveryStatus('SomeNewCarrierState')).toBe('EN_COURS');
 });
});
