/** A complete `config.yaml`. Synthetic: no real host, name or VAT number (T10). */
export const CONFIG = `odoo:
  url: https://odoo.example.com/
paperless:
  url: http://paperless.example.org:8000
documentTypes:
  invoice: Invoice
  creditNote: Credit note
  eInvoice: E-invoice
customFields:
  odooId: Odoo ID
  amount: Amount
  eInvoice: E-invoice
tags:
  company: example-co
  peppol: peppol
storagePaths:
  purchase: Example - Purchase
  sales: Example - Sales
correspondents:
  BE0000000097: Exemple Fournisseur
  BE 0000.000.196: Client Fictif
`
