-- Only signed-in users may record their own app views
DROP POLICY IF EXISTS "Insert views for existing apps" ON public.app_views;
CREATE POLICY "Signed-in users record own views" ON public.app_views
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid() AND EXISTS (SELECT 1 FROM public.apps a WHERE a.id = app_id AND a.status = 'approved'));

-- Clients cannot self-claim APK install rewards
CREATE OR REPLACE FUNCTION public.guard_profile_privileged()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $$
BEGIN
  IF public.is_privileged_writer() THEN RETURN NEW; END IF;
  NEW.apk_installed := OLD.apk_installed;
  NEW.apk_installed_at := OLD.apk_installed_at;
  NEW.referred_by := OLD.referred_by;
  NEW.is_admin := OLD.is_admin;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_profile_privileged ON public.profiles;
CREATE TRIGGER guard_profile_privileged BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_privileged();

-- Campaign activation requires admin approval
CREATE OR REPLACE FUNCTION public.guard_ad_campaign_status()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $$
BEGIN
  IF public.is_privileged_writer() THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'pending';
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((NEW.status = 'paused' AND OLD.status = 'active')
         OR (NEW.status = 'active' AND OLD.status = 'paused')) THEN
      NEW.status := OLD.status;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_ad_campaign_status ON public.ad_campaigns;
CREATE TRIGGER guard_ad_campaign_status BEFORE INSERT OR UPDATE ON public.ad_campaigns
  FOR EACH ROW EXECUTE FUNCTION public.guard_ad_campaign_status();
