const { redact } = require('../utils/redact');
const whatsappService = require('../services/whatsapp.service');
const BaseController = require('./base.controller');
const qrcode = require('qrcode');

const tenantScope = (req) =>
  req.tenantContext
    ? {
        branch_id: req.tenantContext.branchId,
        branch_name: req.tenantContext.branchName,
        license: req.tenantContext.licenseId,
      }
    : {};

const activeBranchId = (req) =>
  req.tenantContext?.branchId ||
  req.body?.branch_id ||
  req.query?.branch_id ||
  req.session?.selectedBranchId ||
  req.session?.branch_id ||
  req.user?.branch_id ||
  req.user?.branch?._id ||
  req.user?.default_branch_id ||
  req.user?.branch_access?.[0]?.branch_id;

const branchIdentity = (req, branchId) => ({
  _id: branchId,
  ...(req.tenantContext ? { license: req.tenantContext.licenseId } : {}),
});

const templateScope = (req) =>
  req.tenantContext ? tenantScope(req) : { branch_id: activeBranchId(req) };

class WhatsAppController extends BaseController {
  constructor() {
    super();
  }

  /*
   * Whether this branch's QR-linked WhatsApp rides the signed connector
   * (I5/I6) instead of the in-process client. When it does, the screen's
   * init/QR/status calls are answered from the state the connector mirrors
   * through /connector/whatsapp/state - same shapes, different engine.
   */
  async _resolveDeviceId(req, branchId, requested) {
    const supplied = String(requested || '').trim();
    if (supplied) return supplied;
    const Branch = require('../models/branch.model');
    const branch = await Branch.findOne(branchIdentity(req, branchId)).select('whatsapp_device_id').lean();
    return String(branch?.whatsapp_device_id || 'default_device').trim();
  }

  async _connectorTransport(req, branchId) {
    try {
      const db = req.db;
      if (!db || !branchId) return false;
      const { ObjectId } = require('mongodb');
      const q = ObjectId.isValid(String(branchId))
        ? { branch_id: new ObjectId(String(branchId)) }
        : { branch_id: branchId };
      const row = await db.collection('messaging_settings').findOne(q);
      return !!(row && row.whatsapp_transport === 'connector');
    } catch (e) {
      return false;
    }
  }

  /**
   * Initialize WhatsApp client and generate QR code
   */
  async initializeConnection(req, res) {
    try {
      const branchId = activeBranchId(req);
      let device_id = String(req.body?.device_id || req.query?.device_id || '').trim();

      if (!branchId) {
        return res.json({
          type: 'error',
          message: 'Branch ID not found. Please ensure you are logged in.',
        });
      }

      device_id = await this._resolveDeviceId(req, branchId, device_id);
      const result = await whatsappService.initializeClient(device_id, branchId);

      // Save device_id to branch settings
      if (result.status) {
        try {
          const Branch = require('../models/branch.model');
          await Branch.updateOne(branchIdentity(req, branchId), {
            $set: { whatsapp_device_id: device_id },
          });
        } catch (error) {
          console.error('Error saving device_id:', error);
        }
      }

      return res.json({
        type: result.status ? 'success' : 'error',
        message: result.message,
        data: {
          connected: result.connected,
          device_id: device_id,
          qr_code: result.qrCode || null,
          qr_status: result.qrStatus || null,
        },
      });
    } catch (error) {
      console.error('Error in initializeConnection:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /** Request an eight-character WhatsApp Linked Devices pairing code. */
  async connectPairingCode(req, res) {
    try {
      const branchId = activeBranchId(req);
      const deviceId = String(req.body?.device_id || '').trim();
      const phoneNumber = String(req.body?.phone_number || '').trim();
      if (!branchId || !deviceId || !phoneNumber) return res.status(400).json({ type: 'error', message: 'Branch, device ID and phone number are required.' });
      const result = await whatsappService.connectWithPairingCode(deviceId, branchId, phoneNumber);
      if (!result.status) return res.status(400).json({ type: 'error', message: result.message });
      try {
        const Branch = require('../models/branch.model');
        await Branch.updateOne(branchIdentity(req, branchId), { $set: { whatsapp_device_id: deviceId } });
      } catch (error) { console.warn('[WhatsApp] Could not save linked device id:', error.message); }
      return res.json({ type: 'success', message: result.message, data: { pairing_code: result.pairingCode || null, status: whatsappService.getConnectionStatus(deviceId, branchId) } });
    } catch (error) {
      console.error('Error requesting WhatsApp pairing code:', error);
      return res.status(400).json({ type: 'error', message: error.message });
    }
  }

  /** Send a receipt from the saved sale record, without opening a browser tab. */
  async sendReceipt(req, res) {
    try {
      const branchId = activeBranchId(req);
      const saleId = String(req.body?.sale_id || '').trim();
      if (!branchId || !saleId) return res.status(400).json({ type: 'error', message: 'A saved sale is required before sending its receipt.' });
      const Sale = require('../models/sale.model');
      const scope = tenantScope(req);
      // Checkout can provide the human-readable invoice number or a Mongo id.
      // Accept both, while keeping every lookup scoped to the active tenant.
      let sale = await Sale.findOne({ sales_id: saleId, ...scope });
      if (!sale && /^[a-f\d]{24}$/i.test(saleId)) {
        sale = await Sale.findOne({ _id: saleId, ...scope });
      }
      if (!sale) return res.status(404).json({ type: 'error', message: 'Saved sale not found in this branch. Save the sale before sending its receipt.' });
      const phoneNumber = String(req.body?.phone_number || sale.customer_phone || '').trim();
      if (!phoneNumber) return res.status(400).json({ type: 'error', message: 'This customer has no phone number on the saved sale. Add a WhatsApp number in Customer details and try again.' });
      const money = (value) => (Number(value) || 0).toLocaleString('fr-DZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const total = Number(sale.sales_total || sale.total || 0);
      const pending = Math.max(0, Number(sale.payment_pending || sale.pending || 0));
      const paid = Math.max(0, Number(sale.paid_amount ?? sale.payment_paid ?? (total - pending)));
      const items = Array.isArray(sale.items) ? sale.items : [];
      const lines = items.map((item, index) => {
        const name = item.item_name || item.name || item.product_name || ('Article ' + (index + 1));
        const qty = Number(item.item_quantity ?? item.quantity ?? 0);
        const price = Number(item.item_price ?? item.price ?? item.unit_price ?? 0);
        const lineTotal = Number(item.item_total ?? item.total ?? qty * price);
        return (index + 1) + '. ' + name + ' — ' + qty + ' × ' + money(price) + ' DA = ' + money(lineTotal) + ' DA';
      });
      const date = sale.created_date || sale.date || new Date();
      const storeName = sale.branch_name || req.tenantContext?.branchName || 'POSNIC';
      const subtotal = Number(sale.items_subtotal ?? sale.subtotal_amount ?? total);
      const discount = Number(sale.discount || sale.discount_amount || 0);
      const defaultReceipt = [
        '🧾 ' + storeName,
        'Ticket : ' + (sale.sales_id || sale.invoice_number || sale._id),
        'Date : ' + new Date(date).toLocaleString('fr-DZ'),
        '',
        'ARTICLES',
        ...(lines.length ? lines : ['Détails des articles indisponibles']),
        '',
        'Sous-total : ' + money(subtotal) + ' DA',
        'Remise : ' + money(discount) + ' DA',
        'TOTAL : ' + money(total) + ' DA',
        'Payé : ' + money(paid) + ' DA',
        'Reste à payer : ' + money(pending) + ' DA',
        '',
        'Merci pour votre confiance.'
      ].join('\n');
      let receipt = defaultReceipt;
      try {
        const Template = require('../models/whatsapp-template.model');
        const template = await Template.findOne({ ...templateScope(req), template_type: 'sales_receipt', is_active: true }).sort({ updated_at: -1 }).lean();
        if (template?.message) {
          const values = {
            customer_name: sale.customer_name || sale.client_name || 'Client',
            company_name: storeName,
            sale_id: sale.sales_id || sale.invoice_number || sale._id,
            sale_date: new Date(date).toLocaleString('fr-DZ'),
            total_amount: money(total),
            subtotal: money(subtotal),
            discount: money(discount),
            paid_amount: money(paid),
            outstanding_amount: money(pending),
            items_list: lines.join('\n') || 'Détails des articles indisponibles',
          };
          receipt = String(template.message).replace(/\{([a-z_]+)\}/gi, (match, key) =>
            Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match
          );
        }
      } catch (templateError) {
        console.warn('[WhatsApp] Receipt template lookup failed; using built-in receipt:', templateError.message);
      }
      const Branch = require('../models/branch.model');
      const branch = await Branch.findOne(branchIdentity(req, branchId));
      const deviceId = branch?.whatsapp_device_id || req.body?.device_id || 'default_device';
      const result = await whatsappService.sendMessage(deviceId, branchId, phoneNumber, receipt);
      if (!result.status) return res.status(503).json({ type: 'error', message: result.message });
      return res.json({ type: 'success', message: 'Receipt sent directly through the linked WhatsApp account.', data: { message_id: result.messageId || null } });
    } catch (error) {
      console.error('Error sending WhatsApp receipt:', error);
      return res.status(500).json({ type: 'error', message: error.message || 'Could not send the WhatsApp receipt.' });
    }
  }

  /**
   * Get QR code for scanning
   */
  async getQRCode(req, res) {
    try {
      let device_id = String(req.query?.device_id || '').trim();

      // Get branch_id with multiple fallbacks
      const branchId = activeBranchId(req);

      if (!branchId) {
        return res.json({
          type: 'error',
          message: 'Device ID and Branch ID are required',
        });
      }

      device_id = await this._resolveDeviceId(req, branchId, device_id);
      const rawQrCode = whatsappService.getQRCode(device_id, branchId);
      const qrCode = rawQrCode
        ? rawQrCode.startsWith && rawQrCode.startsWith('data:')
          ? rawQrCode
          : await qrcode.toDataURL(rawQrCode)
        : null;
      const status = whatsappService.getConnectionStatus(device_id, branchId);

      return res.json({
        type: 'success',
        data: {
          qr_code: qrCode,
          status: status,
          device_id: device_id,
        },
      });
    } catch (error) {
      console.error('Error in getQRCode:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Get connection status
   */
  async getConnectionStatus(req, res) {
    try {
      let deviceId = String(req.query.device_id || '').trim();

      // Debug session data
      console.log('WhatsApp status check - Session data:', {
        session: req.session,
        user: req.user,
        selectedBranchId: req.session?.selectedBranchId,
        branch_id: req.session?.branch_id,
        user_branch_id: req.user?.branch_id,
        user_branch: req.user?.branch?._id,
        default_branch_id: req.user?.default_branch_id,
        branch_access: req.user?.branch_access,
      });

      const resolvedBranchId = activeBranchId(req);

      console.log('Resolved branch ID:', resolvedBranchId);

      if (!resolvedBranchId) {
        return res.json({ type: 'error', message: 'Branch ID not found. Please select a store.' });
      }

      // The branch is the source of truth for the linked-device identifier.
      // This lets the Settings page and topbar connector recover it without
      // generating a replacement ID or asking the cashier to type it again.
      if (!deviceId) {
        const Branch = require('../models/branch.model');
        const branch = await Branch.findOne(branchIdentity(req, resolvedBranchId))
          .select('whatsapp_device_id').lean();
        deviceId = String(branch && branch.whatsapp_device_id || '').trim();
      }
      deviceId = await this._resolveDeviceId(req, resolvedBranchId, deviceId);
      const hasSavedSession = typeof whatsappService.hasSavedSession === 'function' &&
        whatsappService.hasSavedSession(deviceId, resolvedBranchId);
      // Rehydrate a previously linked device after restart or an interrupted
      // disconnect. Never create a fresh QR session for a device without creds.
      const currentStatus = whatsappService.getConnectionStatus(deviceId, resolvedBranchId);
      if (hasSavedSession && ['not_initialized', 'disconnected', 'error'].includes(currentStatus)) {
        const restored = await whatsappService.initializeClient(deviceId, resolvedBranchId);
        if (!restored.status) {
          return res.json({ type: 'error', message: restored.message, data: { status: 'disconnected', device_id: deviceId, connected: false, has_saved_session: true } });
        }
      }
      const status = whatsappService.getConnectionStatus(deviceId, resolvedBranchId);

      return res.json({
        type: 'success',
        data: {
          status: status,
          device_id: deviceId,
          has_saved_session: hasSavedSession,
          connected: status === 'connected',
          phone_number: whatsappService.getConnectedPhone(deviceId, resolvedBranchId),
          connection_error: whatsappService.getConnectionError(deviceId, resolvedBranchId)?.message || null,
          disconnect_code: whatsappService.getConnectionError(deviceId, resolvedBranchId)?.code || null,
        },
      });
    } catch (error) {
      console.error('Error in getConnectionStatus:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Logout and disconnect WhatsApp
   */
  async logout(req, res) {
    try {
      let device_id = String(req.body?.device_id || '').trim();

      // Get branch_id with multiple fallbacks
      const branchId = activeBranchId(req);

      if (!branchId) {
        return res.json({
          type: 'error',
          message: 'Device ID and Branch ID are required',
        });
      }

      device_id = await this._resolveDeviceId(req, branchId, device_id);
      const result = await whatsappService.logout(device_id, branchId);

      return res.json({
        type: result.status ? 'success' : 'error',
        message: result.message,
      });
    } catch (error) {
      console.error('Error in logout:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Remove device and clear from database
   */
  async removeDevice(req, res) {
    try {
      const { device_id } = req.body;
      const branchId = activeBranchId(req);

      if (!device_id || !branchId) {
        return res.json({
          type: 'error',
          message: 'Device ID and Branch ID are required',
        });
      }

      // Try to clear the device_id from branch
      try {
        const Branch = require('../models/branch.model');
        await Branch.updateOne(branchIdentity(req, branchId), { $set: { whatsapp_device_id: '' } });
      } catch (error) {
        console.error('Error clearing device_id from branch:', error);
      }

      // Safe logout attempt to ensure session is cleared locally as well
      try {
        await whatsappService.logout(device_id, branchId);
      } catch (e) {
        console.log(
          'Safe logout during remove device failed (expected if already logged out):',
          e.message
        );
      }

      return res.json({
        type: 'success',
        message: 'Device removed successfully',
      });
    } catch (error) {
      console.error('Error in removeDevice:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Send WhatsApp message
   */
  async sendDocument(req, res) {
    try {
      const branchId = activeBranchId(req);
      const phoneNumber = String(req.body?.phone_number || '').trim();
      const encoded = String(req.body?.file_base64 || '').trim();
      if (!branchId) return res.status(400).json({ type: 'error', message: 'Boutique introuvable. Reconnectez-vous puis réessayez.' });
      if (!phoneNumber) return res.status(400).json({ type: 'error', message: 'Numéro WhatsApp destinataire manquant.' });
      if (!encoded || encoded.length > 16 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
        return res.status(400).json({ type: 'error', message: 'Le PDF est absent, invalide ou dépasse la limite autorisée.' });
      }
      const pdf = Buffer.from(encoded, 'base64');
      if (!pdf.length || pdf.length > 12 * 1024 * 1024 || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
        return res.status(400).json({ type: 'error', message: 'Le fichier reçu n’est pas un PDF valide ou dépasse 12 Mo.' });
      }
      const Branch = require('../models/branch.model');
      const branch = await Branch.findOne(branchIdentity(req, branchId));
      const deviceId = branch?.whatsapp_device_id || req.body?.device_id || 'default_device';
      const fileName = String(req.body?.file_name || 'SamarinaPOS-Rapport-Cloture.pdf')
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').slice(0, 120);
      const caption = String(req.body?.caption || '').slice(0, 1000);
      const result = await whatsappService.sendDocument(deviceId, branchId, phoneNumber, pdf, fileName, caption);
      if (!result.status) return res.status(503).json({ type: 'error', message: result.message || 'Échec de l’envoi du PDF WhatsApp.' });
      return res.json({ type: 'success', message: result.message, data: { message_id: result.messageId || null } });
    } catch (error) {
      console.error('[WHATSAPP PDF] Send failed:', error?.message || error);
      return res.status(500).json({ type: 'error', message: error.message || 'Impossible d’envoyer le rapport PDF.' });
    }
  }

  async sendMessage(req, res) {
    try {
      console.log('[WHATSAPP SEND] ========== START ==========');
      console.log('[WHATSAPP SEND] Request body:', redact(req.body));

      const { device_id, phone_number, message, template_id, sale_id } = req.body;

      // Get branch_id with multiple fallbacks
      const branchId = activeBranchId(req);
      const license = req.tenantContext?.licenseId;

      console.log('[WHATSAPP SEND] Branch ID resolved:', branchId);

      if (!phone_number) {
        return res.json({
          type: 'error',
          message: 'Phone number is required',
        });
      }

      if (!message && !template_id) {
        return res.json({
          type: 'error',
          message: 'Message or template is required',
        });
      }

      // If device_id not provided, get it from branch settings
      let deviceId = device_id;
      if (!deviceId) {
        try {
          const Branch = require('../models/branch.model');
          const branch = await Branch.findOne(branchIdentity(req, branchId));
          deviceId = branch?.whatsapp_device_id || 'default_device';
        } catch (error) {
          deviceId = 'default_device';
        }
      }

      if (!branchId) {
        return res.json({
          type: 'error',
          message: 'Branch ID not found. Please ensure you are logged in.',
        });
      }

      let finalMessage = message;

      // If template_id is provided, get template content
      if (template_id) {
        try {
          console.log('Looking for template:', { template_id, branch_id: branchId });
          const Template = require('../models/whatsapp-template.model');
          const { ObjectId } = require('mongoose').Types;

          // Convert template_id to ObjectId
          let templateIdObj;
          try {
            templateIdObj = new ObjectId(template_id);
          } catch (err) {
            console.log('Invalid ObjectId format:', template_id);
            return res.json({
              type: 'error',
              message: 'Invalid template ID format',
            });
          }

          const template = await Template.findOne({ _id: templateIdObj, ...tenantScope(req) });

          if (template) {
            finalMessage = template.message;

            // Get sale data for variable replacement
            console.log('Checking sale_id for variable replacement:', sale_id);
            if (sale_id) {
              try {
                const Sale = require('../models/sale.model');
                console.log('Looking for sale with ID:', sale_id);
                const sale = await Sale.findOne({
                  _id: sale_id,
                  ...(req.tenantContext
                    ? {
                        branch_id: branchId,
                        branch_name: req.tenantContext.branchName,
                        license,
                      }
                    : {}),
                });
                console.log('Found sale data:', sale);

                if (sale) {
                  console.log('Original template message:', finalMessage);

                  // Populate branch if needed
                  if (!sale.branch_id && sale.branch) {
                    await sale.populate('branch_id');
                  }

                  // Calculate totals
                  const subtotal = sale.items_subtotal || sale.subtotal_amount || 0;
                  const discount = sale.discount || 0;
                  const tax = sale.tax || 0;
                  const total = sale.sales_total || 0;

                  // Calculate GST breakdown from items
                  let totalCGST = 0;
                  let totalSGST = 0;
                  let totalIGST = 0;

                  if (sale.items && sale.items.length > 0) {
                    console.log('[GST DEBUG] Sale customer_gst_type:', sale.customer_gst_type);
                    sale.items.forEach((item, idx) => {
                      console.log(`[GST DEBUG] Item ${idx + 1} (${item.item_name}):`, {
                        cgst_tax: item.cgst_tax,
                        sgst_tax: item.sgst_tax,
                        igst_tax: item.igst_tax,
                        tax_amount: item.tax_amount,
                        tax: item.tax,
                        tax_type: item.tax_type,
                        tax_name: item.tax_name,
                      });

                      // First try to use the stored GST values
                      let itemCGST = item.cgst_tax || 0;
                      let itemSGST = item.sgst_tax || 0;
                      let itemIGST = item.igst_tax || 0;

                      // If GST values are 0 but tax exists, calculate from tax_amount
                      if (itemCGST === 0 && itemSGST === 0 && itemIGST === 0) {
                        const taxAmount = item.tax_amount || item.tax || 0;

                        if (taxAmount > 0) {
                          // Check tax type or customer GST type to determine CGST/SGST vs IGST
                          const isIGST =
                            item.tax_type === 'IGST' ||
                            sale.customer_gst_type === 'igst' ||
                            item.tax_name?.toLowerCase().includes('igst');

                          console.log(`[GST DEBUG] Item ${idx + 1} - Tax calculation:`, {
                            taxAmount,
                            isIGST,
                            calculated_cgst: isIGST ? 0 : taxAmount / 2,
                            calculated_sgst: isIGST ? 0 : taxAmount / 2,
                            calculated_igst: isIGST ? taxAmount : 0,
                          });

                          if (isIGST) {
                            itemIGST = taxAmount;
                          } else {
                            // For CGST+SGST, split the tax equally
                            itemCGST = taxAmount / 2;
                            itemSGST = taxAmount / 2;
                          }
                        }
                      }

                      totalCGST += itemCGST;
                      totalSGST += itemSGST;
                      totalIGST += itemIGST;
                    });

                    console.log('[GST DEBUG] Final GST totals:', {
                      totalCGST: totalCGST.toFixed(2),
                      totalSGST: totalSGST.toFixed(2),
                      totalIGST: totalIGST.toFixed(2),
                    });
                  }

                  // Replace template variables with actual data
                  finalMessage = finalMessage.replace(
                    /{customer_name}/g,
                    sale.customer_name || 'Valued Customer'
                  );
                  finalMessage = finalMessage.replace(/{sale_id}/g, sale.sales_id || sale._id);
                  finalMessage = finalMessage.replace(
                    /{sale_date}/g,
                    new Date(sale.date).toLocaleDateString()
                  );
                  finalMessage = finalMessage.replace(/{total_amount}/g, total.toFixed(2));
                  finalMessage = finalMessage.replace(/{company_name}/g, 'Your Company');

                  // Branch details
                  finalMessage = finalMessage.replace(/{branch_name}/g, sale.branch_name || '');
                  finalMessage = finalMessage.replace(
                    /{branch_address}/g,
                    sale.branch_id?.address || ''
                  );
                  finalMessage = finalMessage.replace(
                    /{branch_phone}/g,
                    sale.branch_id?.phone || ''
                  );
                  finalMessage = finalMessage.replace(
                    /{branch_email}/g,
                    sale.branch_id?.email || ''
                  );

                  // Amount breakdown
                  finalMessage = finalMessage.replace(/{subtotal}/g, subtotal.toFixed(2));
                  finalMessage = finalMessage.replace(/{discount}/g, discount.toFixed(2));
                  finalMessage = finalMessage.replace(/{tax}/g, tax.toFixed(2));

                  // GST breakdown
                  finalMessage = finalMessage.replace(/{cgst}/g, totalCGST.toFixed(2));
                  finalMessage = finalMessage.replace(/{sgst}/g, totalSGST.toFixed(2));
                  finalMessage = finalMessage.replace(/{igst}/g, totalIGST.toFixed(2));

                  // Items list
                  if (sale.items && sale.items.length > 0) {
                    console.log('Sale items data:', sale.items);
                    let itemsList = '\n📋 Items:\n';
                    sale.items.forEach((item, index) => {
                      console.log(`Item ${index + 1}:`, item);
                      const itemTotal =
                        item.item_total || item.total_amount || item.total || item.price || '0';
                      console.log(`Item total for ${item.item_name}:`, itemTotal);
                      itemsList += `${index + 1}. ${item.item_name} - Qty: ${item.item_quantity} - ₹${itemTotal}\n`;
                    });
                    finalMessage = finalMessage.replace(/{items_list}/g, itemsList);
                  } else {
                    finalMessage = finalMessage.replace(/{items_list}/g, '');
                  }

                  console.log('Template after variable replacement:', finalMessage);
                } else {
                  console.log('Sale not found with ID:', sale_id);
                }
              } catch (error) {
                console.log('Error getting sale data for template variables:', error);
              }
            } else {
              console.log('No sale_id provided for variable replacement');
            }

            console.log('Template message loaded:', finalMessage);
          } else {
            console.log('Template not found with ID:', template_id);
            return res.json({
              type: 'error',
              message: 'Template not found',
            });
          }
        } catch (error) {
          console.error('Error fetching template:', error);
          return res.json({
            type: 'error',
            message: 'Failed to fetch template: ' + error.message,
          });
        }
      }

      const result = await whatsappService.sendMessage(
        deviceId,
        branchId,
        phone_number,
        finalMessage
      );

      // Add small delay before sending response to prevent frontend detached frame error
      await new Promise((resolve) => setTimeout(resolve, 100));

      return res.json({
        type: result.status ? 'success' : 'error',
        message: result.message,
      });
    } catch (error) {
      console.error('[WHATSAPP SEND] ERROR:', error);
      console.error('[WHATSAPP SEND] Error stack:', error.stack);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Save WhatsApp template
   */
  /*
   * Edit a template that already exists.
   *
   * The route for this has been live and calling a method that was never
   * written, so every "Template updated" attempt returned a 500. Express did
   * not catch it at startup because the route wraps the call in an arrow
   * function - the wrapper IS a function, so registration succeeds and the
   * TypeError only surfaces when someone actually presses save.
   *
   * Scoped the same way saveTemplate scopes: the lookup carries templateScope,
   * so a template id from another shop finds nothing rather than being
   * rewritten. Never trust the id alone.
   */
  async updateTemplate(req, res) {
    try {
      const { template_id, name, message, template_type } = req.body;

      if (!template_id) {
        return res.json({ type: 'error', message: 'Template id is required' });
      }
      if (!name || !message) {
        return res.json({
          type: 'error',
          message: 'Template name and message are required',
        });
      }

      const branchId = activeBranchId(req);
      if (!branchId && !req.tenantContext) {
        return res.json({
          type: 'error',
          message: 'Branch ID not found. Please ensure you are logged in.',
        });
      }

      const Template = require('../models/whatsapp-template.model');
      const template = await Template.findOneAndUpdate(
        { _id: template_id, ...templateScope(req) },
        {
          $set: {
            name,
            message,
            template_type: template_type || 'general',
            updated_at: new Date(),
          },
        },
        { new: true }
      );

      if (!template) {
        return res.json({ type: 'error', message: 'Template not found' });
      }

      return res.json({
        type: 'success',
        message: 'Template updated successfully',
        data: template,
      });
    } catch (error) {
      console.error('Error in updateTemplate:', error);
      return res.json({ type: 'error', message: error.message });
    }
  }

  async saveTemplate(req, res) {
    try {
      const { name, message, template_type } = req.body;

      console.log('saveTemplate - Request body:', { name, message, template_type });
      console.log('saveTemplate - Session data:', {
        session: req.session,
        user: req.user,
        selectedBranchId: req.session?.selectedBranchId,
        branch_id: req.session?.branch_id,
        user_branch_id: req.user?.branch_id,
      });

      // Get branch_id from parameter first, then fallback to session
      const branchId = activeBranchId(req);

      console.log('saveTemplate - Resolved branch ID:', branchId);

      if (!branchId) {
        return res.json({
          type: 'error',
          message: 'Branch ID not found. Please ensure you are logged in.',
        });
      }

      if (!name || !message) {
        return res.json({
          type: 'error',
          message: 'Template name and message are required',
        });
      }

      const Template = require('../models/whatsapp-template.model');
      const template = new Template({
        ...templateScope(req),
        name: name,
        message: message,
        template_type: template_type || 'general',
        created_at: new Date(),
        updated_at: new Date(),
      });

      await template.save();

      return res.json({
        type: 'success',
        message: 'Template saved successfully',
        data: template,
      });
    } catch (error) {
      console.error('Error saving template:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Get WhatsApp templates
   */
  async getTemplates(req, res) {
    try {
      const branchId = activeBranchId(req);

      console.log('getTemplates - Session:', {
        selectedBranchId: req.session?.selectedBranchId,
        session_branch_id: req.session?.branch_id,
        user_branch_id: req.user?.branch_id,
        resolved_branchId: branchId,
      });

      if (!branchId) {
        return res.json({
          type: 'error',
          message: 'Branch ID not found. Please ensure you are logged in.',
        });
      }

      const Template = require('../models/whatsapp-template.model');
      const templates = await Template.find(templateScope(req)).sort({ created_at: -1 });

      return res.json({
        type: 'success',
        message: 'Templates retrieved successfully',
        data: templates,
      });
    } catch (error) {
      console.error('Error getting templates:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Delete WhatsApp template
   */
  async deleteTemplate(req, res) {
    try {
      const { template_id } = req.body;

      if (!template_id) {
        return res.json({
          type: 'error',
          message: 'Template ID is required',
        });
      }

      const Template = require('../models/whatsapp-template.model');
      await Template.deleteOne({ _id: template_id, ...tenantScope(req) });

      return res.json({
        type: 'success',
        message: 'Template deleted successfully',
      });
    } catch (error) {
      console.error('Error deleting template:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }

  /**
   * Get sales receipt template with data
   */
  async getSalesReceiptTemplate(req, res) {
    try {
      const { template_id, sale_id } = req.body;

      if (!template_id || !sale_id) {
        return res.json({
          type: 'error',
          message: 'Template ID and Sale ID are required',
        });
      }

      // Get template
      const Template = require('../models/whatsapp-template.model');
      const template = await Template.findOne({ _id: template_id, ...tenantScope(req) });

      if (!template) {
        return res.json({
          type: 'error',
          message: 'Template not found',
        });
      }

      // Get sale data
      const Sale = require('../models/sale.model');
      const sale = await Sale.findOne({
        _id: sale_id,
        ...(req.tenantContext
          ? {
              branch_id: req.tenantContext.branchId,
              branch_name: req.tenantContext.branchName,
              license: req.tenantContext.licenseId,
            }
          : {}),
      });

      if (!sale) {
        return res.json({
          type: 'error',
          message: 'Sale not found',
        });
      }

      // Replace template variables with actual data
      let message = template.message;

      // Common variables
      message = message.replace(/{customer_name}/g, sale.customer_name || 'Valued Customer');
      message = message.replace(/{sale_id}/g, sale.sales_id || sale._id);
      message = message.replace(/{sale_date}/g, new Date(sale.date).toLocaleDateString());
      message = message.replace(/{total_amount}/g, sale.sales_total || '0');
      message = message.replace(/{company_name}/g, 'Your Company'); // You can get this from settings

      // Items list
      if (sale.items && sale.items.length > 0) {
        let itemsList = '\n📋 Items:\n';
        sale.items.forEach((item, index) => {
          itemsList += `${index + 1}. ${item.item_name} - Qty: ${item.item_quantity} - ₹${item.item_total}\n`;
        });
        message = message.replace(/{items_list}/g, itemsList);
      } else {
        message = message.replace(/{items_list}/g, '');
      }

      return res.json({
        type: 'success',
        message: 'Template processed successfully',
        data: {
          message: message,
          template_name: template.name,
        },
      });
    } catch (error) {
      console.error('Error processing template:', error);
      return res.json({
        type: 'error',
        message: error.message,
      });
    }
  }
}

module.exports = new WhatsAppController();
