/**
 * Stock Routes
 * Phase 4: Stock Adjustments, Stock Takes, Production, Transfers, Waste
 */

import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import { stockCountSchema } from './stock.count.js';
import {
  getAdjustments, createAdjustment,
  getStockTakes, createStockTake,
  getProductions, createProduction,
  getTransfers, createTransfer, updateTransferStatus,
  getWasteRecords, createWasteRecord,
  getDoughBatches, wasteDoughBatch,
  getProductionStock, wasteProductionBatch,
} from './stock.controller.js';

const router = Router();
const stockRoles = ['Super Admin', 'Admin', 'Manager', 'Store Manager', 'Kitchen Manager'];

// ── Stock Adjustments ──
router.get('/adjustments', authenticate, authorize(stockRoles), getAdjustments);
router.post('/adjustments', authenticate, authorize(stockRoles), createAdjustment);

// ── Stock Takes ──
router.get('/takes', authenticate, authorize(stockRoles), getStockTakes);
router.post('/takes', authenticate, authorize(stockRoles), validateRequest({ body: stockCountSchema }), createStockTake);

// ── Production ──
router.get('/productions', authenticate, getProductions);
router.post('/productions', authenticate, authorize(stockRoles), createProduction);

// ── Transfers ──
router.get('/transfers', authenticate, getTransfers);
router.post('/transfers', authenticate, authorize(stockRoles), createTransfer);
router.put('/transfers/:id', authenticate, authorize(stockRoles), updateTransferStatus);

// ── Waste Records ──
router.get('/waste', authenticate, authorize(stockRoles), getWasteRecords);
router.post('/waste', authenticate, authorize(stockRoles), createWasteRecord);

// ── Dough / Short-Life Batches ──
router.get('/dough-batches', authenticate, authorize(stockRoles), getDoughBatches);
router.post('/dough-batches/:id/waste', authenticate, authorize(stockRoles), wasteDoughBatch);

// ── Production Stock (production items) ──
router.get('/production-stock', authenticate, getProductionStock);
router.post('/production-batches/:id/waste', authenticate, authorize(stockRoles), wasteProductionBatch);

export default router;
