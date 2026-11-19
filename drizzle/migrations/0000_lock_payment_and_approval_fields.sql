CREATE OR REPLACE FUNCTION public.is_privileged_writer()
RETURNS boolean LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT current_user NOT IN ('authenticated','anon') OR public.has_role(auth.uid(), 'admin'::app_role)
$$;

CREATE OR REPLACE FUNCTION public.guard_apps_status()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.is_privileged_writer() THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'pending'; NEW.is_verified := false; NEW.verified_until := NULL;
    NEW.is_featured := false; NEW.is_popular := false;
  ELSE
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'pending' THEN NEW.status := OLD.status; END IF;
    NEW.is_verified := OLD.is_verified; NEW.verified_until := OLD.verified_until;
    NEW.is_featured := OLD.is_featured; NEW.is_popular := OLD.is_popular;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_apps_status ON public.apps;
CREATE TRIGGER guard_apps_status BEFORE INSERT OR UPDATE ON public.apps
FOR EACH ROW EXECUTE FUNCTION public.guard_apps_status();

CREATE OR REPLACE FUNCTION public.guard_draft_payment()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user NOT IN ('authenticated','anon') THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.payment_status := 'pending'; NEW.payment_id := NULL;
  ELSE
    NEW.payment_status := OLD.payment_status; NEW.payment_id := OLD.payment_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_draft_payment ON public.app_drafts;
CREATE TRIGGER guard_draft_payment BEFORE INSERT OR UPDATE ON public.app_drafts
FOR EACH ROW EXECUTE FUNCTION public.guard_draft_payment();

CREATE OR REPLACE FUNCTION public.guard_app_purchases()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.is_privileged_writer()
     OR EXISTS (SELECT 1 FROM public.apps a WHERE a.id = NEW.app_id AND a.user_id = auth.uid()) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'pending'; NEW.proof_status := 'pending'; NEW.expires_at := NULL;
  ELSE
    IF NEW.status = 'cancelled' THEN
      NULL;
    ELSIF NEW.status = 'pending' THEN
      NEW.proof_status := 'pending';
    ELSE
      NEW.status := OLD.status; NEW.proof_status := OLD.proof_status;
    END IF;
    IF NEW.status <> 'pending' THEN NEW.proof_status := OLD.proof_status; END IF;
    NEW.expires_at := OLD.expires_at; NEW.paid_at := OLD.paid_at;
    NEW.last_payment_id := OLD.last_payment_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_app_purchases ON public.app_purchases;
CREATE TRIGGER guard_app_purchases BEFORE INSERT OR UPDATE ON public.app_purchases
FOR EACH ROW EXECUTE FUNCTION public.guard_app_purchases();

CREATE OR REPLACE FUNCTION public.guard_service_subscriptions()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE svc public.subscription_services%ROWTYPE;
BEGIN
  IF public.is_privileged_writer() THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO svc FROM public.subscription_services WHERE id = NEW.service_id AND is_active;
    IF NOT FOUND OR svc.trial_period_secs <= 0 THEN
      RAISE EXCEPTION 'Paid subscriptions require a verified payment';
    END IF;
    IF EXISTS (SELECT 1 FROM public.service_subscriptions s
               WHERE s.subscriber_id = NEW.subscriber_id AND s.service_id = NEW.service_id AND s.used_trial) THEN
      RAISE EXCEPTION 'Trial already used';
    END IF;
    NEW.app_id := svc.app_id; NEW.developer_id := svc.developer_id;
    NEW.price_snapshot := svc.price; NEW.period_secs := svc.period_secs;
    NEW.trial_period_secs := svc.trial_period_secs; NEW.approve_periods := svc.approve_periods;
    NEW.access_url := svc.access_url; NEW.status := 'trialing'; NEW.used_trial := true;
    NEW.trial_end_ts := now() + make_interval(secs => svc.trial_period_secs);
    NEW.service_end_ts := NEW.trial_end_ts; NEW.next_charge_ts := NEW.trial_end_ts;
    NEW.last_payment_id := NULL;
  ELSE
    IF auth.uid() = OLD.developer_id AND auth.uid() <> OLD.subscriber_id THEN
      -- developers may only cancel
      IF NEW.status <> 'cancelled' THEN NEW.status := OLD.status; END IF;
      NEW.auto_renew := OLD.auto_renew;
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NEW.status = 'cancelled' THEN NULL;
      ELSIF OLD.status = 'cancelled' AND OLD.service_end_ts > now() THEN
        NEW.status := CASE WHEN OLD.trial_end_ts IS NOT NULL AND OLD.trial_end_ts > now() THEN 'trialing' ELSE 'active' END;
      ELSE NEW.status := OLD.status; END IF;
    END IF;
    NEW.service_id := OLD.service_id; NEW.subscriber_id := OLD.subscriber_id;
    NEW.developer_id := OLD.developer_id; NEW.app_id := OLD.app_id;
    NEW.price_snapshot := OLD.price_snapshot; NEW.period_secs := OLD.period_secs;
    NEW.trial_period_secs := OLD.trial_period_secs; NEW.approve_periods := OLD.approve_periods;
    NEW.trial_end_ts := OLD.trial_end_ts; NEW.service_end_ts := OLD.service_end_ts;
    NEW.next_charge_ts := OLD.next_charge_ts; NEW.used_trial := OLD.used_trial;
    NEW.last_payment_id := OLD.last_payment_id; NEW.access_url := OLD.access_url;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_service_subscriptions ON public.service_subscriptions;
CREATE TRIGGER guard_service_subscriptions BEFORE INSERT OR UPDATE ON public.service_subscriptions
FOR EACH ROW EXECUTE FUNCTION public.guard_service_subscriptions();

DROP POLICY IF EXISTS "Authenticated users can upload files" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can update their files" ON storage.objects;
CREATE POLICY "Users upload to own folder" ON storage.objects FOR INSERT TO authenticated
WITH CHECK (bucket_id = 'app-assets' AND (storage.foldername(name))[1] = auth.uid()::text);
CREATE POLICY "Users update own files" ON storage.objects FOR UPDATE TO authenticated
USING (bucket_id = 'app-assets' AND owner_id = auth.uid()::text)
WITH CHECK (bucket_id = 'app-assets' AND owner_id = auth.uid()::text AND (storage.foldername(name))[1] = auth.uid()::text);