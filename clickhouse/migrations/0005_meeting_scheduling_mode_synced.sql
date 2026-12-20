-- Apply separately after Fivetran has synced both new columns. Verify with
-- clickhouse/admin/unsynced_view_columns.sql before applying this migration.
-- meetings
-- Not synced yet, NULL until Fivetran adds the column: reassignedfromcloserid
CREATE OR REPLACE VIEW analytics.meetings
DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT
    _id AS id,
    toUnixTimestamp64Milli(_creationtime) AS creation_time_ms,
    bookingprogramname AS booking_program_name,
    meetingjoinurl AS meeting_join_url,
    assignedcloserid AS assigned_closer_id,
    leadname AS lead_name,
    utmtruncated AS utm_truncated,
    CAST(createdat AS Nullable(Int64)) AS created_at_ms,
    opportunityid AS opportunity_id,
    callclassification AS call_classification,
    calendlyeventuri AS calendly_event_uri,
    attributionresolutionversion AS attribution_resolution_version,
    calendlyinviteeuri AS calendly_invitee_uri,
    meetinglocationtype AS meeting_location_type,
    bookingprogrammappingstatus AS booking_program_mapping_status,
    CAST(attributionresolvedat AS Nullable(Int64)) AS attribution_resolved_at_ms,
    bookingprogramid AS booking_program_id,
    attributionresolution AS attribution_resolution,
    durationminutes AS duration_minutes,
    utmparams AS utm_params_json,
    assumeNotNull(tenantid) AS tenant_id,
    CAST(operationsstatssyncedat AS Nullable(Int64)) AS operations_stats_synced_at_ms,
    CAST(scheduledat AS Nullable(Int64)) AS scheduled_at_ms,
    status AS status,
    CAST(fathomlinksavedat AS Nullable(Int64)) AS fathom_link_saved_at_ms,
    fathomlink AS fathom_link,
    CAST(canceledat AS Nullable(Int64)) AS canceled_at_ms,
    rescheduledfrommeetingid AS rescheduled_from_meeting_id,
    noshowsource AS no_show_source,
    CAST(noshowmarkedat AS Nullable(Int64)) AS no_show_marked_at_ms,
    noshowmarkedbyuserid AS no_show_marked_by_user_id,
    noshowreason AS no_show_reason,
    soldprogramid AS sold_program_id,
    soldprogramname AS sold_program_name,
    zoomjoinurl AS zoom_join_url,
    CAST(heldmarkedat AS Nullable(Int64)) AS held_marked_at_ms,
    CAST(NULL AS Nullable(String)) AS reassigned_from_closer_id,
    CAST(bookingprovider AS Nullable(String)) AS booking_provider,
    CAST(isextended AS Nullable(Bool)) AS is_extended
FROM convex_app.meetings FINAL
WHERE NOT _fivetran_deleted;
