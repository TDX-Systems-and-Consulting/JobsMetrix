const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '../../kytrac-app.js'), 'utf8');
const src = app.slice(app.indexOf('function jobCustomerSearch('), app.indexOf('function jobOpenAddCustomer('));
function form(editing, vals) {
  const els = {}, el = id => els[id] || (els[id] = { value: vals[id] || '', style: {}, innerHTML: '' });
  const customers = [{ id: 'c1', name: 'Acme LLC', email: 'a@example.com', address: '1 Other St' }, { id: 'c2', name: 'Two Homes', addresses: ['2 A St', '3 B St'] }];
  const f = new Function('document', 'allCustomers', 'conEditingJobId', 'refSetJob', 'esc', src + 'return { jobPickCustomer, jobCustomerSearch };')({ getElementById: el }, customers, editing, () => {}, String);
  return { ...f, el };
}
test('picking a customer on an existing job keeps the job address and fills the email', () => {
  for (const id of ['c1', 'c2']) { const f = form('job1', { jobAddress: '9 Job Rd' }); f.jobPickCustomer(id); assert.equal(f.el('jobAddress').value, '9 Job Rd'); assert.equal(f.el('jobCustomerId').value, id); }
  const f = form('job1', { jobAddress: '9 Job Rd' }); f.jobPickCustomer('c1'); assert.equal(f.el('jobEmail').value, 'a@example.com');
});
test('a new job, or one with no address, still gets the customer address', () => {
  let f = form(null, { jobAddress: '' }); f.jobPickCustomer('c1'); assert.equal(f.el('jobAddress').value, '1 Other St');
  f = form('job1', { jobAddress: '' }); f.jobPickCustomer('c2'); assert.equal(f.el('jobAddress').value, '2 A St');
});
test('tapping into the name keeps the link; changing the name clears it', () => {
  const f = form('job1', { jobCustomerId: 'c1' }); f.jobCustomerSearch('Acme LLC'); assert.equal(f.el('jobCustomerId').value, 'c1');
  f.jobCustomerSearch('Acme'); assert.equal(f.el('jobCustomerId').value, '');
});
