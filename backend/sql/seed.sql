WITH RECURSIVE seq(id) AS (
    SELECT 1
    UNION ALL SELECT id + 1 FROM seq WHERE id < 1000
)
INSERT INTO customers (id, name, email, city)
SELECT id, printf('Customer %04d', id),
       printf('customer%04d@retail.test', id),
       CASE id % 6
           WHEN 0 THEN 'Seattle'
           WHEN 1 THEN 'Austin'
           WHEN 2 THEN 'Boston'
           WHEN 3 THEN 'Denver'
           WHEN 4 THEN 'Miami'
           ELSE 'Portland'
       END
FROM seq;

WITH RECURSIVE seq(id) AS (
    SELECT 1
    UNION ALL SELECT id + 1 FROM seq WHERE id < 1000
)
INSERT INTO products (id, name, category, price, stock)
SELECT id,
       CASE id % 6
           WHEN 0 THEN 'Everyday Cotton Tee'
           WHEN 1 THEN 'Trail Running Shoes'
           WHEN 2 THEN 'Insulated Travel Bottle'
           WHEN 3 THEN 'Wireless Headphones'
           WHEN 4 THEN 'Canvas Weekend Bag'
           ELSE 'Classic Denim Jacket'
       END || ' ' || printf('%04d', id),
       CASE id % 6
           WHEN 0 THEN 'Apparel'
           WHEN 1 THEN 'Footwear'
           WHEN 2 THEN 'Home'
           WHEN 3 THEN 'Electronics'
           WHEN 4 THEN 'Accessories'
           ELSE 'Apparel'
       END,
       round(12.99 + (id % 80) * 1.25, 2),
       5 + (id % 96)
FROM seq;

WITH RECURSIVE seq(id) AS (
    SELECT 1
    UNION ALL SELECT id + 1 FROM seq WHERE id < 1000
)
INSERT INTO orders (id, customer_id, status, order_date, total)
SELECT id,
       id,
       CASE id % 4
           WHEN 0 THEN 'delivered'
           WHEN 1 THEN 'shipped'
           WHEN 2 THEN 'processing'
           ELSE 'delivered'
       END,
       date('now', printf('-%d days', id % 180)),
       round(20.00 + (id % 240) * 1.37, 2)
FROM seq;

WITH RECURSIVE seq(id) AS (
    SELECT 1
    UNION ALL SELECT id + 1 FROM seq WHERE id < 1000
)
INSERT INTO order_items (id, order_id, product_id, quantity, unit_price)
SELECT id, id, id, 1 + (id % 3), round(12.99 + (id % 80) * 1.25, 2)
FROM seq;

INSERT INTO support_policies (id, topic, details) VALUES
    (1, 'shipping', 'Standard shipping usually takes 3-5 business days. Tracking is available after dispatch.'),
    (2, 'returns', 'Unused items can be returned within 30 days of delivery. Keep the order number and original packaging.'),
    (3, 'refunds', 'After an approved return arrives, refunds are sent to the original payment method within 5-10 business days.'),
    (4, 'payments', 'We accept major credit and debit cards. Payment details are never requested in chat.'),
    (5, 'contact', 'For a human support request, share the issue and your order number; do not share passwords or full card numbers.');
