-- 015_products_image_path.sql: Ensure image_path column exists on products table

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'products' AND column_name = 'image_path'
    ) THEN
        ALTER TABLE products ADD COLUMN image_path TEXT DEFAULT '';
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'products' AND column_name = 'image_url'
    ) THEN
        UPDATE products SET image_path = image_url WHERE (image_path IS NULL OR image_path = '') AND image_url IS NOT NULL AND image_url != '';
    END IF;
END $$;
