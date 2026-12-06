-- Sign in / sign up with Google: Google identities next to Facebook ones (the Google account's "sub" as subject).
ALTER TABLE user_identities DROP CONSTRAINT user_identities_provider_check;
ALTER TABLE user_identities ADD CONSTRAINT user_identities_provider_check CHECK (provider IN ('facebook', 'google'));
