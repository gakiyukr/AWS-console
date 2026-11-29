-- 0023：OCI 帳號套餐識別（D／C 共用）。
-- plan_type 由 OSP Gateway ListSubscriptions 偵測後快取（FREE_TIER／PAYG）；
-- 查詢失敗不寫入，保持 NULL 由前端顯示「未偵測」。
ALTER TABLE oci_accounts ADD COLUMN plan_type TEXT;
