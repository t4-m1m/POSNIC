const fs = require('fs');
const path = require('path');

const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

describe('bulk catalogue photo assignment', () => {
  const controller = read('api/src/controllers/items.controller.js');
  const service = read('api/src/services/item.service.js');
  const repository = read('api/src/repositories/item.repository.js');

  test('bulk photo endpoint never calls the full product update path', () => {
    const start = controller.indexOf('async bulkAssignPhotos');
    const end = controller.indexOf('async uploadItemMultiImage', start);
    const handler = controller.slice(start, end);
    expect(handler).toContain('this.service.updateItemPhoto(');
    expect(handler).not.toContain('this.service.updateItem(');
  });

  test('photo update is a scoped Mongo $set limited to image fields', () => {
    expect(service).toContain('this.repository.updateItemPhoto({ id, image, branchId, licenseId })');
    const start = repository.indexOf('async updateItemPhoto(');
    const end = repository.indexOf('async updateQuantity(', start);
    const method = repository.slice(start, end);
    expect(method).toContain('this.listScope({ branchId, licenseId })');
    expect(method).toContain('collection.updateOne(');
    expect(method).toContain('$set: {');
    expect(method).toContain('image_url: image');
    expect(method).not.toContain('replaceOne(');
    expect(method).not.toContain('upsert: true');
  });
});
