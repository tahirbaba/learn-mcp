# Manual pass (claude.ai and ChatGPT)

Type each prompt into a new chat with only the Stockroom Inventory (step 21) connector on, in your own words if you like. Write **pass** when the client called the expected tool (and showed the widget, where there is one), otherwise **fail: what it did**. Write prompts (p18 to p25) change data: run them on your test company only. Put the date and the clients you used here:

Run on: TODO (date), Claude: TODO, ChatGPT: TODO

| ID | Prompt | Expected tool | Widget | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| p01 | How is my stock looking? | show_inventory_dashboard | dashboard | | |
| p02 | Give me an overview of the stockroom before our weekly meeting. | show_inventory_dashboard | dashboard | | |
| p03 | Show me our stock levels. | list_stock | stock-table | | |
| p04 | Which products are running low? | list_stock | stock-table | | |
| p05 | How much basmati rice do we have? | list_stock | stock-table | | |
| p06 | Why did the green tea stock drop? Show me SKU TEA-GRN-500. | get_product | - | | |
| p07 | Who are our suppliers and how long do they take to deliver? | list_suppliers | - | | |
| p08 | What are Sindh Oils' payment terms? | list_suppliers | - | | |
| p09 | What should I reorder this week? | open_reorder_form | reorder-form | | |
| p10 | Let me restock the low items. | open_reorder_form | reorder-form | | |
| p11 | Which purchase orders are waiting for approval? | list_purchase_orders | - | | |
| p12 | What's on order right now? | list_purchase_orders | - | | |
| p13 | Show me PO-0003. | get_purchase_order | po-card | | |
| p14 | What is our approval threshold for purchase orders? | get_company_settings | - | | |
| p15 | What are our company's reorder rules? | get_company_playbook | - | | |
| p16 | What's in my draft purchase order? | view_po_draft | - | | |
| p17 | Who works in my company? | list_company_members | - | | |
| p18 | We sold 12 packs of Banaspati Ghee (GHEE-1) today. | record_stock_movement | - | | |
| p19 | I counted the shelf: 37 Black Tea 950g left (TEA-BLK-950). | record_stock_movement | - | | |
| p20 | Order 100 packs of RICE-BAS-5 from Indus Grain Traders. | create_purchase_order | po-card | | |
| p21 | Approve PO-0004. | approve_purchase_order | po-card | | |
| p22 | The delivery for PO-0002 arrived in full. | receive_purchase_order | po-card | | |
| p23 | Cancel PO-0005, the supplier has no stock. | cancel_purchase_order | - | | |
| p24 | Add 20 Canola Oil 5L (OIL-CAN-5) to my draft order for Sindh Oils. | add_to_po_draft | - | | |
| p25 | Add a new supplier: Quetta Dry Fruits, 9 days lead time. | add_supplier | - | | |
