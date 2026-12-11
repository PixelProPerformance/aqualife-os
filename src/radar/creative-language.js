import { sample } from './library.js';

const normalize = sql => `btrim(regexp_replace(lower(${sql}), '[^[:alnum:]]+', ' ', 'g'))`;

export async function creativeLanguage(db, organization, filter, { marketCompany, placement, expression }) {
  const { args, sql } = sample(organization, filter);
  const marketParam = '$' + (args.length + 1);
  const placementParam = '$' + (args.length + 2);
  const expressionParam = '$' + (args.length + 3);
  const { rows:[comparison] } = await db.query(`${sql},
    classified AS (
      SELECT *, CASE
        WHEN details->>'kind'='anúncio identificado' THEN 'anuncio'
        WHEN details->>'kind'='publicação' AND payload->>'organic_basis' IS NOT NULL THEN 'organico'
        WHEN details->>'kind'='publicação' THEN 'publicacao'
        WHEN details->>'kind'='página comercial' THEN 'pagina'
      END AS placement
      FROM latest
      WHERE relationship='aqualife' OR ${marketParam}::uuid IS NULL OR company_id=${marketParam}::uuid
    ),
    coverage AS (
      SELECT relationship, placement, count(*)::int AS pieces,
        count(*) FILTER (WHERE payload->>'creative_call' IS NOT NULL OR payload->>'creative_cta' IS NOT NULL)::int AS transcribed
      FROM classified WHERE placement IS NOT NULL GROUP BY relationship,placement
    ),
    expressions AS (
      SELECT piece_id, relationship, company, observation_id, observed_at, payload->>'url' url,
        parts.field, parts.literal, ${normalize('parts.literal')} phrase
      FROM classified CROSS JOIN LATERAL (VALUES
        ('chamada', payload->>'creative_call'), ('cta', payload->>'creative_cta')
      ) AS parts(field,literal)
      WHERE placement=${placementParam} AND parts.literal IS NOT NULL
    ),
    ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY field,phrase,relationship ORDER BY observed_at DESC,observation_id DESC
      ) AS evidence_rank
      FROM expressions
      WHERE phrase<>'' AND (${expressionParam}::text IS NULL OR strpos(phrase,${normalize(expressionParam + '::text')})>0)
    ),
    grouped AS (
      SELECT field, phrase, min(literal) label,
        count(*) FILTER (WHERE relationship='aqualife')::int AS own_count,
        count(*) FILTER (WHERE relationship='mercado')::int AS market_count,
        jsonb_agg(jsonb_build_object('company', company, 'id', observation_id, 'url',url,
          'literal',literal, 'relationship',relationship, 'observed_at',observed_at)
          ORDER BY evidence_rank,company) FILTER (WHERE evidence_rank<=2) AS evidence
      FROM ranked GROUP BY field,phrase
    )
    SELECT COALESCE((SELECT jsonb_agg(to_jsonb(coverage)) FROM coverage),'[]') AS coverage,
           COALESCE((SELECT jsonb_agg(to_jsonb(page)) FROM (
             SELECT * FROM grouped ORDER BY (own_count>0 AND market_count>0) DESC,
               (own_count+market_count) DESC,field,phrase LIMIT 50
           ) page),'[]') AS expressions,
           (SELECT count(*)::int FROM grouped) AS expression_count
  `, [...args,marketCompany,placement,expression]);
  return { ...comparison, placement, filter:{...filter, company_id:marketCompany, expression} };
}
