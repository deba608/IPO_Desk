-- Add Integrated Registry to the Registrar enum (additive only). Before this,
-- its IPOs were persisted as "kfintech".
ALTER TYPE "Registrar" ADD VALUE 'integratedregistry';
