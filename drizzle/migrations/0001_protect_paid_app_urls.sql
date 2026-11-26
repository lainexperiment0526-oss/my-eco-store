CREATE TABLE IF NOT EXISTS public.app_access_urls (
  app_id uuid PRIMARY KEY REFERENCES public.apps(id) ON DELETE CASCADE,
  url text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.app_access_urls FROM anon, authenticated;
GRANT ALL ON public.app_access_urls TO service_role;
ALTER TABLE public.app_access_urls ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.protect_paid_app_url()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE is_paid boolean := (NEW.pricing_model = 'paid' AND COALESCE(NEW.price_amount,0) > 0);
BEGIN
  IF is_paid THEN
    IF COALESCE(NEW.website_url,'') <> '' THEN
      INSERT INTO public.app_access_urls(app_id, url) VALUES (NEW.id, NEW.website_url)
      ON CONFLICT (app_id) DO UPDATE SET url = EXCLUDED.url, updated_at = now();
    END IF;
    NEW.website_url := '';
  ELSIF COALESCE(NEW.website_url,'') = '' THEN
    SELECT url INTO NEW.website_url FROM public.app_access_urls WHERE app_id = NEW.id;
    NEW.website_url := COALESCE(NEW.website_url, '');
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_protect_paid_app_url ON public.apps;
CREATE TRIGGER trg_protect_paid_app_url BEFORE INSERT OR UPDATE ON public.apps
FOR EACH ROW EXECUTE FUNCTION public.protect_paid_app_url();

UPDATE public.apps SET website_url = website_url WHERE pricing_model = 'paid' AND COALESCE(price_amount,0) > 0;

CREATE OR REPLACE FUNCTION public.get_app_access_url(_app_id uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE a record; uid uuid := auth.uid();
BEGIN
  SELECT id, user_id, website_url, pricing_model, price_amount, status INTO a FROM public.apps WHERE id = _app_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT (a.pricing_model = 'paid' AND COALESCE(a.price_amount,0) > 0) THEN
    IF a.status = 'approved' OR a.user_id = uid OR public.has_role(uid, 'admin') THEN RETURN a.website_url; END IF;
    RETURN NULL;
  END IF;
  IF uid IS NULL THEN RETURN NULL; END IF;
  IF a.user_id = uid OR public.has_role(uid, 'admin') OR EXISTS (
    SELECT 1 FROM public.app_purchases p WHERE p.app_id = _app_id AND p.user_id = uid AND p.status = 'active'
      AND (p.purchase_type = 'onetime' OR (p.expires_at IS NOT NULL AND p.expires_at > now()))
  ) THEN
    RETURN (SELECT url FROM public.app_access_urls WHERE app_id = _app_id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.get_app_access_url(uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_app_access_url(uuid) TO authenticated;