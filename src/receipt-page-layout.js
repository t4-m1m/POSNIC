(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PosnicReceiptPage = factory();
}(typeof window !== 'undefined' ? window : this, function () {
  // Self-contained: Electron executes the same function in its print window.
  // Call after fonts and images load, before opening the print dialog/spooler.
  function fitDocument(doc, options) {
    var receipt = doc.querySelector('.rd-document[data-receipt-design], .receipt-artboard[data-receipt-studio="true"], .receipt-stack-paper[data-receipt-studio="true"]');
    var format = receipt && (receipt.getAttribute('data-receipt-design') || receipt.getAttribute('data-receipt-width'));
    if (!['58', '80', '112'].includes(format)) return null;
    // Thermal drivers address the print head, not the edge-to-edge roll.
    // Sending an 80 mm raster to a 72 mm (576-dot) head crops its right edge;
    // centring 72 mm content on that page adds another unwanted 4 mm offset.
    // The printer itself supplies the unprintable sides of the physical roll.
    var width = { '58': 48, '80': 72, '112': 104 }[format];
    var physicalWidth = { '58': 58, '80': 80, '112': 112 }[format];
    // Never measure body.scrollHeight: it includes the preview/window height.
    var height = receipt.getBoundingClientRect().height;
    if (!Number.isFinite(height) || height <= 0) throw new Error('The receipt could not be measured.');
    // One CSS pixel of rounding tolerance; the receipt includes its own small
    // top/bottom padding. Keep long receipts paginated instead of clipping them.
    var style = doc.getElementById('rd-fitted-paper');
    if (!style) {
      style = doc.createElement('style');
      style.id = 'rd-fitted-paper';
    }
    // Thermal rolls use automatic continuous length. Keep only the printable
    // head width; never synthesize a short custom page that can split a long bill.
    var pageSize = 'auto';
    style.textContent = '@page{size:' + pageSize + ';margin:0;}' +
      '@media print{html,body{width:' + physicalWidth + 'mm!important;height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important;margin:0!important;padding:0!important;}.rd-document,.receipt-stack-paper,.receipt-artboard{width:' + width + 'mm!important;max-width:' + width + 'mm!important;height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important;margin-left:auto!important;margin-right:auto!important;break-inside:avoid!important;page-break-inside:avoid!important;}}' + '@media print{.receipt-stack-block:has(.receipt-stack-logo){padding-top:0!important;padding-bottom:2px!important;margin:0!important;line-height:0!important}.receipt-stack-block:has(.receipt-stack-logo)+.receipt-stack-block{padding-top:2px!important;margin-top:0!important}.receipt-stack-logo{margin:0!important;vertical-align:top!important}}';
    // Rendered receipts carry their base style in the body. Keep the fitted
    // dimensions last so that the base @page size:auto cannot override them.
    (doc.body || doc.head).appendChild(style);
    return { width: width * 1000 };
  }
  // Serialized into the hidden Electron window. A completed HTTP load can
  // still be an empty 404 response, so readiness must include actual content.
  async function prepareDocument(doc, expectedReceipt, options) {
    var cleanups = [], timer;
    var timeout = options && options.timeoutMs || 15000;
    function loaded(element, ready) {
      return new Promise(function (resolve, reject) {
        function done() { resolve(); }
        function failed() { reject(new Error('Could not load a receipt asset. Nothing was printed.')); }
        element.addEventListener('load', done);
        element.addEventListener('error', failed);
        cleanups.push(function () {
          element.removeEventListener('load', done);
          element.removeEventListener('error', failed);
        });
        if (ready()) resolve();
      });
    }
    try {
      await Promise.race([
        (async function () {
          // CSS can introduce fonts; reading fonts.ready before CSS arrives
          // can resolve against the old, empty FontFaceSet on the first print.
          await Promise.all(Array.from(doc.querySelectorAll('link[rel="stylesheet"]')).filter(function (link) {
            return !link.disabled;
          }).map(function (link) { return loaded(link, function () { return !!link.sheet; }); }));
          var content = expectedReceipt ? doc.querySelector('.rd-document[data-receipt-design], .receipt-artboard[data-receipt-studio="true"], .receipt-stack-paper[data-receipt-studio="true"]') : doc.body;
          if (!content) throw new Error('The receipt document did not load.');
          content.getBoundingClientRect();
          await Promise.all([
            doc.fonts ? doc.fonts.ready : Promise.resolve(),
            Promise.all(Array.from(doc.images).filter(function (img) { return !!img.getAttribute('src'); }).map(async function (img) {
              img.loading = 'eager';
              if (img.complete && !img.naturalWidth) throw new Error('Could not load a receipt image. Nothing was printed.');
              await loaded(img, function () { return img.complete && img.naturalWidth > 0; });
              if (img.decode) await img.decode();
            }))
          ]);
          if (doc.fonts && Array.from(doc.fonts).some(function (font) { return font.status === 'error'; })) {
            throw new Error('Could not load a receipt font. Nothing was printed.');
          }
          var text = (content.innerText || content.textContent || '').trim();
          var image = Array.from(content.querySelectorAll('img')).some(function (img) {
            var rect = img.getBoundingClientRect();
            return img.naturalWidth > 0 && rect.width > 0 && rect.height > 0;
          });
          if (!text && !image) throw new Error('The print document is blank.');
          if (expectedReceipt && content.getBoundingClientRect().height <= 0) throw new Error('The receipt is not visible.');
          // Flush layout only after all assets resolve. The raster path also
          // waits for Chromium's painted frame before capturing each strip.
          content.getBoundingClientRect();
        })(),
        new Promise(function (_, reject) {
          timer = setTimeout(function () { reject(new Error('Receipt preparation timed out. Nothing was printed. Please try again.')); }, timeout);
        })
      ]);
    } finally {
      clearTimeout(timer);
      cleanups.forEach(function (cleanup) { cleanup(); });
    }
  }
  return { fitDocument: fitDocument, prepareDocument: prepareDocument };
}));
