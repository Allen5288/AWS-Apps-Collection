'use strict';

// Text-level checks on template.yaml. The stack has never been deployed
// and there is no SAM CLI in the test environment, so these pin the
// properties that matter (on-demand table, least-privilege policy,
// secret as a NoEcho parameter, no body in access logs) without
// pretending to validate the template against AWS.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const template = fs.readFileSync(
  path.join(__dirname, '..', 'template.yaml'),
  'utf8',
);

test('table is on-demand with PITR and encryption', () => {
  assert.match(template, /BillingMode: PAY_PER_REQUEST/);
  assert.match(template, /PointInTimeRecoveryEnabled: true/);
  assert.match(template, /SSEEnabled: true/);
});

test('both role secrets are NoEcho parameters, never literals', () => {
  assert.match(template, /StrataSecret:[\s\S]*?NoEcho: true/);
  assert.match(template, /STRATA_SECRET: !Ref StrataSecret/);
  assert.match(template, /ManagerSecret:[\s\S]*?NoEcho: true/);
  assert.match(template, /MANAGER_SECRET: !Ref ManagerSecret/);
});

test('function policy is own-table only, no Scan; Update/Delete for Day 2', () => {
  assert.match(template, /dynamodb:ConditionCheckItem/);
  assert.doesNotMatch(template, /dynamodb:TransactWriteItems/);
  assert.match(template, /Resource: !GetAtt RequestsTable\.Arn/);
  assert.doesNotMatch(template, /dynamodb:Scan/);
  assert.match(template, /dynamodb:UpdateItem/);
  assert.match(template, /dynamodb:DeleteItem/);
  assert.doesNotMatch(template, /Resource: '\*'/);
});

test('all seven routes are wired to the one function', () => {
  assert.match(template, /Method: POST\s*\n\s*Path: \/requests\b/);
  assert.match(template, /Method: GET\s*\n\s*Path: \/requests\b/);
  assert.match(template, /Path: \/requests\/\{requestId\}/);
  assert.match(template, /Method: PATCH\s*\n\s*Path: \/requests\/\{requestId\}\/status/);
  assert.match(template, /Method: POST\s*\n\s*Path: \/requests\/\{requestId\}\/photo-slots/);
  assert.match(template, /Path: \/requests\/\{requestId\}\/photos\/\{photoId\}\/confirm/);
  assert.match(template, /Method: GET\s*\n\s*Path: \/requests\/\{requestId\}\/photos\/\{photoId\}\/download/);
});

test('photo bucket is private and the function is scoped to buildings/*', () => {
  assert.match(template, /Type: AWS::S3::Bucket/);
  assert.match(template, /BlockPublicAcls: true/);
  assert.match(template, /BlockPublicPolicy: true/);
  assert.match(template, /RestrictPublicBuckets: true/);
  assert.match(template, /SSEAlgorithm: AES256/);
  assert.match(template, /PHOTO_BUCKET: !Ref PhotoBucket/);
  assert.match(template, /s3:PutObject/);
  assert.match(template, /s3:GetObject/);
  assert.match(template, /s3:DeleteObject/);
  assert.match(template, /Resource: !Sub '\$\{PhotoBucket\.Arn\}\/buildings\/\*'/);
  assert.doesNotMatch(template, /s3:ListBucket/);
});

test('access logs carry no body or headers; throttling is set', () => {
  assert.doesNotMatch(template, /\$context\.requestBody/);
  assert.match(template, /ThrottlingRateLimit: 10/);
  assert.match(template, /RetentionInDays: 14/);
});

test('runtime matches the other cases: nodejs20.x on arm64', () => {
  assert.match(template, /Runtime: nodejs20\.x/);
  assert.match(template, /- arm64/);
});

test('Day 4 topics exist; email subscription is conditional on the parameter', () => {
  assert.match(template, /ManagerTopic:\s*\n\s*Type: AWS::SNS::Topic/);
  assert.match(template, /AlarmTopic:\s*\n\s*Type: AWS::SNS::Topic/);
  assert.match(template, /ManagerNotificationEmail:/);
  assert.match(template, /HasManagerEmail: !Not \[!Equals \[!Ref ManagerNotificationEmail, ''\]\]/);
  assert.equal((template.match(/Condition: HasManagerEmail/g) || []).length, 2);
  assert.match(template, /MANAGER_TOPIC_ARN: !Ref ManagerTopic/);
});

test('publish is scoped to the manager topic only, for both functions', () => {
  assert.equal((template.match(/sns:Publish/g) || []).length, 3); // 2 function policies + alarm topic policy
  assert.equal(
    (template.match(/Sid: OwnManagerTopicOnly[\s\S]*?Resource: !Ref ManagerTopic/g) || []).length,
    2,
  );
});

test('digest function is scheduled daily, read-only on the table, no secrets', () => {
  assert.match(template, /DigestFunction:/);
  assert.match(template, /Handler: handler\.digestHandler/);
  assert.match(template, /Schedule: cron\(0 21 \* \* \? \*\)/);
  assert.match(template, /DIGEST_BUILDING_IDS: !Ref DigestBuildingIds/);
  const digest = template.slice(template.indexOf('DigestFunction:'));
  const digestBlock = digest.slice(0, digest.indexOf('Api5xxAlarm:'));
  assert.match(digestBlock, /dynamodb:Query/);
  assert.doesNotMatch(digestBlock, /dynamodb:(Put|Update|Delete)Item/);
  assert.doesNotMatch(digestBlock, /SECRET/);
  assert.doesNotMatch(digestBlock, /PHOTO_BUCKET/);
});

test('alarms watch API 5xx and both functions errors, to the alarm topic', () => {
  assert.match(template, /Namespace: AWS\/ApiGateway\s*\n\s*MetricName: 5xx/);
  assert.match(template, /Name: ApiId\s*\n\s*Value: !Ref RequestsApi/);
  assert.equal((template.match(/MetricName: Errors/g) || []).length, 2);
  assert.match(template, /Value: !Ref RequestsFunction/);
  assert.match(template, /Value: !Ref DigestFunction/);
  assert.equal((template.match(/AlarmActions:\s*\n\s*- !Ref AlarmTopic/g) || []).length, 3);
  assert.equal((template.match(/TreatMissingData: notBreaching/g) || []).length, 3);
  // CloudWatch needs explicit permission to publish to the alarm topic.
  assert.match(template, /Principal:\s*\n\s*Service: cloudwatch\.amazonaws\.com/);
});

test('Day 5 retention: table TTL on the closing stamp, photos expire at 730 days', () => {
  assert.match(template, /TimeToLiveSpecification:\s*\n\s*AttributeName: retentionExpiresAt\s*\n\s*Enabled: true/);
  assert.match(template, /Id: expire-photos-after-two-years/);
  assert.match(template, /Prefix: buildings\/\s*\n\s*ExpirationInDays: 730/);
  assert.match(template, /ExpiredObjectDeleteMarker: true/);
});

test('Day 5 teardown safety: table and bucket are retained on stack deletion', () => {
  assert.equal((template.match(/DeletionPolicy: Retain/g) || []).length, 2);
  assert.equal((template.match(/UpdateReplacePolicy: Retain/g) || []).length, 2);
});
