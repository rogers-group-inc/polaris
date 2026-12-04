BEGIN;

-- Business rule 206: a service is mapped only while it is monitored.
--
-- From here on the asset PUT refuses a Map pin (mappedServices) on a unit
-- without a Monitor pin (monitoredServices), and un-monitoring a unit un-maps
-- it. A unit mapped before the rule but never monitored is brought into line
-- by MONITORING it, not by unmapping it: the operator asked for it on the
-- Application Map, and unmapping would silently drop its connections. This is
-- the same direction the Application Map auto rules already take ("mapping
-- implies monitoring", appMapDiscoveryService.computePending).
--
-- Only rows that hold such a unit are touched; the appended units keep the
-- mapped order. Bounded by the 64-entry Zod cap on both arrays.

UPDATE "assets" a
SET "monitoredServices" = a."monitoredServices" || ARRAY(
  SELECT u FROM unnest(a."mappedServices") WITH ORDINALITY AS m(u, ord)
  WHERE NOT (u = ANY (a."monitoredServices"))
  ORDER BY ord
)
WHERE EXISTS (
  SELECT 1 FROM unnest(a."mappedServices") AS m(u)
  WHERE NOT (u = ANY (a."monitoredServices"))
);

COMMIT;
