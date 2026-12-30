'use strict';
// What a closing report looks like in one country: which details of the shop it asks for, and what the tax is called.
// A new country is one more entry here. No entry is a fiscal document: what a country asks for has to be checked with a
// local accountant before its entry is added, and the note stays until then.
const TEMPLATES = {
  test: { name: 'Test report', fields: [['name', 'Shop name'], ['taxId', 'Tax number'], ['address', 'Address of the shop'], ['register', 'Cash register']], tax: 'Tax included', taxDigits: 2, note: 'Test report. Not a fiscal document.' },
};
module.exports = { TEMPLATES };
