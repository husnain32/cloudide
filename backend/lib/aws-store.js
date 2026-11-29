// Data layer used in production (on EC2). Every function here talks to one AWS service.
// Credentials come from the EC2 instance role (IMDSv2) - there are NO access keys in code.
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient, QueryCommand, GetCommand, PutCommand, UpdateCommand, DeleteCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, DeleteObjectsCommand,
} = require("@aws-sdk/client-s3");
const { SNSClient, PublishCommand } = require("@aws-sdk/client-sns");
const { CloudWatchClient, PutMetricDataCommand } = require("@aws-sdk/client-cloudwatch");

function createAwsStore(cfg, log) {
  const region = cfg.region;
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const s3 = new S3Client({ region });
  const sns = new SNSClient({ region });
  const cw = new CloudWatchClient({ region });
  const TableName = cfg.tableName;
  const Bucket = cfg.bucketName;

  return {
    // ---------------- DynamoDB: projects (application CRUD) ----------------
    async listProjects(ownerId) {
      const out = await ddb.send(new QueryCommand({
        TableName,
        KeyConditionExpression: "ownerId = :o",
        ExpressionAttributeValues: { ":o": ownerId },
      }));
      return out.Items || [];
    },
    async getProject(ownerId, projectId) {
      const out = await ddb.send(new GetCommand({ TableName, Key: { ownerId, projectId } }));
      return out.Item || null;
    },
    async createProject(item) {
      await ddb.send(new PutCommand({
        TableName, Item: item, ConditionExpression: "attribute_not_exists(projectId)",
      }));
      return item;
    },
    async updateProject(ownerId, projectId, fields) {
      const names = {};
      const values = {};
      const sets = Object.entries(fields).map(([k, v], i) => {
        names[`#f${i}`] = k;
        values[`:v${i}`] = v;
        return `#f${i} = :v${i}`;
      });
      try {
        const out = await ddb.send(new UpdateCommand({
          TableName,
          Key: { ownerId, projectId },
          UpdateExpression: `SET ${sets.join(", ")}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ConditionExpression: "attribute_exists(projectId)",
          ReturnValues: "ALL_NEW",
        }));
        return out.Attributes;
      } catch (e) {
        if (e.name === "ConditionalCheckFailedException") return null;
        throw e;
      }
    },
    async deleteProject(ownerId, projectId) {
      const out = await ddb.send(new DeleteCommand({
        TableName, Key: { ownerId, projectId }, ReturnValues: "ALL_OLD",
      }));
      return out.Attributes || null;
    },

    // ---------------- S3: project files (upload / download / delete) ----------------
    async listFiles(prefix) {
      const out = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: prefix }));
      return (out.Contents || []).map((o) => ({
        name: o.Key.slice(prefix.length),
        size: o.Size,
        lastModified: o.LastModified,
      }));
    },
    async getFile(key) {
      try {
        const out = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
        const body = Buffer.from(await out.Body.transformToByteArray());
        return { body, contentType: out.ContentType, versionId: out.VersionId };
      } catch (e) {
        if (e.name === "NoSuchKey") return null;
        throw e;
      }
    },
    async putFile(key, body, contentType) {
      const out = await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
      return { versionId: out.VersionId };
    },
    async deleteFile(key) {
      await s3.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
    async deletePrefix(prefix) {
      const files = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: prefix }));
      const Objects = (files.Contents || []).map((o) => ({ Key: o.Key }));
      if (Objects.length) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }));
      return Objects.length;
    },

    // ---------------- SNS: application events ----------------
    async notify(subject, message) {
      if (!cfg.topicArn) return;
      try {
        await sns.send(new PublishCommand({ TopicArn: cfg.topicArn, Subject: subject.slice(0, 100), Message: message }));
      } catch (e) {
        log("WARN", "sns_publish_failed", { error: e.message });
      }
    },

    // ---------------- CloudWatch: custom metrics ----------------
    async putMetrics(counters) {
      const MetricData = Object.entries(counters)
        .filter(([, v]) => v > 0)
        .map(([MetricName, Value]) => ({ MetricName, Value, Unit: "Count" }));
      if (!MetricData.length) return;
      await cw.send(new PutMetricDataCommand({ Namespace: cfg.metricsNamespace, MetricData }));
    },
  };
}

module.exports = { createAwsStore };
