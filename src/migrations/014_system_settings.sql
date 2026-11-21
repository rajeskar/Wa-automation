-- 014_system_settings.sql — Dynamic System Settings & White-Label Branding
CREATE TABLE IF NOT EXISTS system_settings (
    key VARCHAR(100) PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Seed default application title if not present
INSERT INTO system_settings (key, value)
VALUES 
    ('app_title', 'WA Automation'),
    ('logo_url', '')
ON CONFLICT (key) DO NOTHING;
