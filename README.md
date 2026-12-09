# CloudIDE — online code editor on AWS

**CSC-490 Introduction to Cloud Computing · Assignment 3 (Complex Computing Problem) · BS(CS)-6 · Bahria University Karachi**

CloudIDE is the cloud IDE proposed in Assignment 1, built and deployed on AWS. Users sign up, create projects, edit and save code files in the browser, upload or download any file, and **run Python or JavaScript in AWS Lambda**. Everything is created by one CloudFormation template using **12 AWS services** on the free tier.

| | |
|---|---|
| **Live URL** | `https://<your-distribution>.cloudfront.net` *(printed by `deploy.sh`)* |
| **Cloud** | Amazon Web Services, new AWS experience (project account), one region: the project's home Region (e.g. `ap-southeast-2` Sydney) |
| **Service model** | PaaS for end users. Inside AWS we use IaaS (EC2, VPC), PaaS (Cognito, API Gateway) and FaaS (Lambda). |

---

## 1. Architecture

![architecture](docs/architecture.png)

The app has three request paths:

1. **Sign-in:** browser → **Cognito** user pool. On sign-up, Cognito fires the **pre-sign-up Lambda** (an event trigger), which validates and auto-confirms the user. Cognito returns a signed JWT ID token.
2. **Projects and files:** browser → **CloudFront** (HTTPS) → **EC2** in our **VPC** (security group allows port 80 from CloudFront only). Express checks the JWT and then calls **DynamoDB** (project CRUD), **S3** (files), **SNS** (event emails) and **CloudWatch** (custom metrics). The **IAM** instance role grants exactly these permissions.
3. **Run code:** browser → **API Gateway** HTTP API. Its JWT authorizer checks the Cognito token, then it invokes a **Lambda** runner (`run-python` or `run-node`). The runner can only write its own logs, and user code runs with no AWS credentials.

**Monitoring and cost:**
- The CloudWatch agent on EC2 ships app logs and memory/disk metrics.
- A metric filter counts `ERROR` lines.
- Six alarms and the **AWS Budgets** alerts notify the team through **SNS** email.

## 2. Services (10–12 required: 8 required + 4 optional)

| # | Service (AWS) | Area | Purpose in CloudIDE | Owner |
|---|---|---|---|---|
| R1 | IAM | Identity | 3 service roles (EC2, 2 Lambda) + 3 team roles (Admin / Developer / Auditor), all least privilege; MFA on the project owner's sign-in (Google 2-Step Verification) | Vikash |
| R2 | EC2 (t3.micro, AL2023) | Compute | Hosts the Node.js/Express backend behind CloudFront | Muhammad Ahsan |
| R3 | DynamoDB | Database | `projects` table: application Create, Read, Update, Delete | Abdul Wasay Rais |
| R4 | S3 | Object storage | Project files: save, upload, download, delete; versioned, private, encrypted | Abdul Wasay Rais |
| R5 | VPC + security group | Network | Own VPC, public subnet, IGW, route table; inbound 80 from CloudFront only, outbound 443 only, no SSH | Muhammad Ahsan |
| R6 | CloudWatch | Monitoring | Agent logs, custom metrics, metric filter, 6 alarms, dashboard | Vikash |
| R7 | AWS Budgets | Cost | $1 monthly budget, email + SNS alerts at 50% / 100% / forecast | Vikash |
| R8 | Lambda | Serverless | `run-python` and `run-node` (HTTP via API Gateway) and `presignup` (Cognito event) | Muhammad Husnain Bin Saeed |
| O1 | API Gateway (HTTP API) | API gateway | `POST /run/{lang}`, Cognito JWT authorizer, throttling, access logs | Muhammad Husnain Bin Saeed |
| O2 | SNS | Notification | Alarm, budget and project-created/deleted emails | Abdul Wasay Rais |
| O3 | CloudFront | CDN / static hosting | HTTPS live URL, edge caching of `/static/*`, hides the EC2 origin | Muhammad Ahsan |
| O4 | Cognito | Identity (app users) | Sign-up / sign-in, JWT tokens checked by EC2 and API Gateway | Muhammad Husnain Bin Saeed |

> Ownership above gives each of 4 members 3 services. The CCP requires groups of **exactly 3**. If your group is 3, give the 4th member's three services one each to the others (4 each). Edit this table before submitting.

**Not counted (deployment tooling):** CloudFormation, CloudShell, and Systems Manager (SSM is used only so admins can reach the VM without opening SSH).

### Changes from Assignment 1
| Assignment 1 | Assignment 3 | Why (1–2 lines) |
|---|---|---|
| Amazon RDS | **DynamoDB** | Always-free 25 GB / 25 RCU-WCU. No DB server, subnet group or public endpoint to secure, and projects are simple key-value records. |
| Cognito listed as "IAM" | **IAM** and **Cognito** as separate services | IAM controls *team/service* access to AWS; Cognito controls *app user* sign-in. Both are needed. |
| Lambda "process user requests" | Lambda **runs user code** + Cognito trigger | Serverless suits short, isolated, pay-per-run code execution. EC2 keeps the always-on API. |
| EC2 "runs code" | EC2 hosts the **backend API** | Running untrusted code on the API server is unsafe; Lambda isolates each run. |
| — | API Gateway, SNS, CloudFront added | Secure the run API, notify the team, and give HTTPS without buying a domain. |
| Realtime collaboration, AI assistant, UI builder, one-click deploy | Deferred | The CCP marks cloud services, not UI. The core edit/save/run loop is built first. |

## 3. Repository layout

```
infra/template.yaml          CloudFormation: all 12 services (single source of truth)
backend/server.js            Express API on EC2 (auth, CRUD, files, metrics, logging)
backend/lib/aws-store.js     DynamoDB / S3 / SNS / CloudWatch calls (AWS SDK v3, instance role)
backend/lib/local-store.js   In-memory stand-ins for LOCAL_DEV testing only
backend/public/              Front-end (index.html, static/app.js, static/styles.css)
lambda/run-python/           Python runner (API Gateway → Lambda)
lambda/run-node/             JavaScript runner (API Gateway → Lambda)
lambda/presignup/            Cognito pre-sign-up trigger
scripts/deploy.sh            One-command deploy / update (CloudShell)
scripts/update-app.sh        Push new app code to EC2 through SSM (no SSH), then clear the CloudFront cache
scripts/evidence.sh          CLI "verify" output for every service → evidence/*.txt
scripts/crud-demo.sh         CRUD through the live API + matching DynamoDB records
scripts/lifecycle-demo.sh    Create → update → verify → delete demo (alarm + S3 object)
scripts/destroy.sh           Full clean-up after the viva
postman/                     Postman collection for every API
docs/architecture.svg/.png   Architecture diagram
```

## 4. Deploy (about 20 minutes, mostly waiting)

### Step 0: one-time setup (new AWS experience)
Our account uses AWS's new project-based experience. Its console opens on a project, for example "Idea Incubator". That experience does **not** allow IAM users with console passwords. Team members are invited to the project instead, and least privilege is shown with IAM **roles**.
1. **Sign in** at console.aws.amazon.com with *Continue with Google* (or your project login). Your project opens.
2. **MFA:** turn on Google 2-Step Verification (myaccount.google.com → *Security* → *2-Step Verification*). Or register an authenticator in AWS Settings: settings.aws.com → *Manage security and sign-in* → *Register device*.
3. **Region:** settings.aws.com → *Projects* → your project → *Region*. Use that Region everywhere. It's chosen by AWS from your address (Asia-Pacific → Sydney `ap-southeast-2`) and can't be changed.
4. **Team:** settings.aws.com → *Team* → invite each member by email.

### Step 1: deploy from AWS CloudShell
Open **CloudShell** (the `>_` icon in the console's top bar). Then either clone your GitHub repo:
```bash
git clone https://github.com/<you>/cloudide.git && cd cloudide
```
or upload `cloudide.zip` (*Actions → Upload file*) and run `unzip cloudide.zip && cd cloudide`.

```bash
cp config.example.env config.env
nano config.env        # set GROUP_NAME, NOTIFY_EMAIL, the user names; Ctrl+O, Enter, Ctrl+X
chmod +x scripts/*.sh
./scripts/deploy.sh
```
The script:
- checks you are **not root**
- uses your project's Region (the Region CloudShell opens in)
- finds the free-tier instance type for your account (`t3.micro` or `t2.micro`)
- looks up CloudFront's managed prefix list for the firewall rule
- uploads the code
- deploys the stack, waits for the app, and prints the **live URL** and member passwords

### Step 2: finish
1. **Confirm the SNS email** ("AWS Notification - Subscription Confirmation" → *Confirm subscription*). Alerts are silent until you do.
2. Open the **live URL** → *Create account* → create a project → **Save** → **▶ Run**.
3. Each invited member signs in with their own login. To show least privilege, they use the *Switch to Developer / Auditor* links printed by `deploy.sh`.

## 5. Evidence checklist for the report

For **each service**, show *create, configure/update, verify* (CCP 3.2-2), with the group name or account ID visible. The group name appears in the app header, resource tags, the CloudFront comment and the dashboard title.

| Service | Create | Configure / update | Verify |
|---|---|---|---|
| CloudFormation (all) | Stack → *Resources* tab (all created) | *Events* tab | `evidence.sh` header |
| IAM | Roles list (filter `cloudide`) | DeveloperRole / ec2-app-role policy JSON; MFA on the project owner (Google 2-Step) | `evidence.sh` R1: Auditor READ allowed, WRITE AccessDenied |
| EC2 | Instances list | *Security* tab: role, IMDSv2 | App footer shows the instance ID; `/api/health` |
| DynamoDB | Tables list | *Additional settings*: capacity 5/5 | *Explore items* after each CRUD step |
| S3 | Bucket list | *Properties*: versioning, encryption; *Permissions*: block public access | *Objects* → `projects/…`, *Show versions* |
| VPC | VPC, subnet, route table | Security group *Inbound rules* (80 ← CloudFront prefix list) | `evidence.sh` R5: direct EC2 request **fails**, CloudFront works |
| CloudWatch | Log groups, alarms | Alarm threshold (`lifecycle-demo.sh`) | Dashboard; Logs Insights on `/cloudide/<stack>/ec2-app` |
| Budgets | Budgets list | Alert thresholds | Billing → *Bills* / *Free tier* page (required screenshot) |
| Lambda | Functions list | *Configuration*: memory, timeout, env | *Monitor* → *View CloudWatch logs* after a run |
| API Gateway | APIs list | Routes + *Authorization* (JWT) + throttling | Postman 200 with token / **401 without** |
| SNS | Topic | Subscription confirmed | Received email (project created / alarm) |
| CloudFront | Distribution | Behaviors (`/static/*` cached, HTTPS redirect) | Live URL in the browser with the padlock |
| Cognito | User pool | *Sign-up* settings, Lambda trigger | *Users* list shows the app users |

**CRUD evidence (3.2-1).** Take each step in the app, then screenshot DynamoDB → *Explore items*:
- **Create:** a new project appears.
- **Read:** the project list loads.
- **Update:** *Edit* → rename / archive; the item changes.
- **Delete:** the item is gone.

Or run the CLI version, which prints the DynamoDB record after each step:
```bash
DEMO_EMAIL=you@gmail.com DEMO_PASSWORD='YourAppPass1' ./scripts/crud-demo.sh
```
**Deletion of a resource (3.2-2):** run `./scripts/lifecycle-demo.sh` (creates, updates and deletes a CloudWatch alarm and S3 object versions). The final clean-up with `destroy.sh` is the full deletion.

**All CLI verification at once:** `./scripts/evidence.sh` → `evidence/evidence-<time>.txt`. Download it with *Actions → Download file*.

## 6. Everyday commands
```bash
./scripts/update-app.sh     # after changing backend/ or frontend code (no SSH needed)
# The code editor (Monaco) is downloaded from npm into backend/public/static/vendor/ the first
# time a bundle is built, so the site never depends on a third-party CDN at run time.
./scripts/deploy.sh         # after changing infra/template.yaml or lambda/ code
./scripts/evidence.sh       # collect verification output
```
Shell on the VM (no SSH port, no key pair): EC2 → instance → *Connect* → **Session Manager**. Logs are at `/var/log/cloudide/app.log`; the service is `systemctl status cloudide`.

Run locally without AWS (in-memory data, code runs on your PC):
```bash
cd backend && npm install && npm run dev    # http://localhost:8080
```

## 7. Security decisions (least privilege)
- **No access keys anywhere.** EC2 uses an instance role through IMDSv2, Lambda uses execution roles, and CloudShell uses your console session. `config.env` and `evidence/` are git-ignored.
- **EC2 role** can only: CRUD on *one* table; get/put/delete under `projects/*` in *one* bucket; publish to *one* topic; put metrics in the `CloudIDE` namespace; read the app bundle.
- **Runner Lambdas** can only write their own log group. User code runs in a child process with an **empty environment**, so it can't read the Lambda's credentials. It also has a 5 s time limit and a 64 KB output cap.
- **Network:** inbound only TCP 80, only from CloudFront's managed prefix list. Outbound only 443. No port 22.
- **Data:** S3 blocks public access, encrypts with SSE-S3 and denies non-TLS requests. DynamoDB is encrypted at rest. Every API checks the user's Cognito JWT, and data is partitioned by the user's `sub`, so users only ever see their own projects.
- **Team roles:** DeveloperRole gets CRUD on the app's table/bucket, Lambda update/invoke, and read-only views. AuditorRole gets view-only plus billing and CloudWatch read. AdminRole gets full access. People sign in with their own MFA-protected login and switch into the role they need. If your account blocks creating these roles, set `CREATE_TEAM_ROLES=false` (the 3 service roles still satisfy R1).

## 8. Cost (free tier)
| Item | Sizing | Free-tier note |
|---|---|---|
| EC2 | 1 × t3.micro/t2.micro, 8 GB gp3 | Free-tier eligible; on new (post-July-2025) accounts it draws from free credits |
| Public IPv4 | 1 address | Charged hourly by AWS (small; covered by free credits / 750 h legacy offer) |
| DynamoDB | provisioned 5 RCU / 5 WCU | Within the always-free 25 / 25 |
| Lambda, API Gateway, Cognito, SNS, CloudFront, CloudWatch | demo traffic | Far below monthly free allowances; logs kept 7 days; ≤ 10 custom metrics / alarms |
| Budgets | 1 budget | Free |

**Stop/clean up:** don't stop the EC2 instance during the viva week. Its public DNS name changes on restart and CloudFront points at it. If that happens: EC2 → instance → copy the new *Public IPv4 DNS*, then CloudFront → distribution → *Origins* → *Edit* → paste it into *Origin domain* → *Save changes*. **After the viva** run:
```bash
./scripts/destroy.sh
```

## 9. Troubleshooting
| Symptom | Fix |
|---|---|
| `deploy.sh` says ROOT | Sign out and sign in normally with your project login (Continue with Google) |
| Stack error mentions `AdminRole` / `DeveloperRole` / `AuditorRole` | Your account blocks creating team roles: set `CREATE_TEAM_ROLES=false` in config.env, delete the failed stack, deploy again |
| Stack fails (`ROLLBACK_COMPLETE`) | CloudFormation → stack → *Events* → first red line. Fix it, delete the stack, run again |
| Group name parameter error | No commas; only letters, digits, spaces and `_ . : / = + @ -` |
| Live URL gives 502/504 for a few minutes | EC2 is still installing Node and npm packages. Check log group `/cloudide/<stack>/ec2-app`, stream `*-bootstrap` |
| "Sign in required" / 401 | Session expired. Sign out and back in |
| Run says "Unauthorized" | The ID token expired. Reload the page |
| No emails | Confirm the SNS subscription; check spam |
| Budgets section empty in evidence | Budgets data appears a few hours after creation |

## 10. GitHub: every member must have commits
Each member commits the part they own. For example:
- **Ahsan:** `infra/` network, EC2 and CloudFront sections, `scripts/deploy.sh`
- **Wasay:** `backend/lib/aws-store.js`, DynamoDB/S3/SNS sections
- **Husnain:** `lambda/`, the API Gateway/Cognito sections, `backend/public/`
- **Vikash:** IAM/CloudWatch/Budgets sections, `scripts/evidence.sh`, `postman/`

```bash
git checkout -b my-part && git add <files> && git commit -m "Add Lambda runners" && git push -u origin my-part   # then open a PR
```
Never commit `config.env`, passwords or keys. `.gitignore` already blocks them.

## 11. Viva notes (one line per question you are likely to get)
- **Why CloudFront in front of EC2?** It gives free HTTPS and a stable URL, caches static files at the edge, and lets the security group accept traffic from CloudFront only.
- **How does the backend reach DynamoDB without keys?** The instance profile gives the IAM role's temporary credentials through IMDSv2. The AWS SDK picks them up automatically.
- **Why Lambda for running code?** Each run is short, isolated and billed per millisecond. A bad program can't crash the API server, and its role can't touch our data.
- **How is the run API protected?** API Gateway's JWT authorizer checks the Cognito token's signature, issuer, audience and expiry before Lambda runs. A request without a token gets 401 and never reaches Lambda. Throttling is 5 req/s with a burst of 10.
- **What happens if the security group rule is wrong?** CloudFront can't reach EC2 and the site returns 504. If we opened 0.0.0.0/0, anyone could bypass CloudFront. (Interdependence of components.)
- **Least privilege example:** the EC2 role can `PutObject` only under `projects/*` in one bucket. The runner role can only write logs.
- **How do you know the system is healthy?** CloudWatch dashboard, alarms on CPU, status check, app errors (via metric filter), Lambda errors and API 5xx, all emailed through SNS.
- **How is cost controlled?** A $1 budget with 50% / 100% / forecast alerts, free-tier instance type chosen automatically, 7-day log retention, provisioned DynamoDB within the free tier, and `destroy.sh`.

## 12. Official documentation used
- AWS Free Tier: https://aws.amazon.com/free/ · EC2 free-tier usage: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html
- CloudFormation: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/Welcome.html
- IAM best practices: https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html
- EC2 user data: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/user-data.html
- VPC security groups: https://docs.aws.amazon.com/vpc/latest/userguide/vpc-security-groups.html · AWS-managed prefix lists: https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html
- DynamoDB: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Introduction.html
- S3 versioning: https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html
- Lambda: https://docs.aws.amazon.com/lambda/latest/dg/welcome.html
- API Gateway JWT authorizers: https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html
- Cognito pre sign-up trigger: https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-sign-up.html
- CloudWatch agent: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Install-CloudWatch-Agent.html
- AWS Budgets: https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html
- SNS: https://docs.aws.amazon.com/sns/latest/dg/welcome.html
- CloudFront: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Introduction.html
- Systems Manager Session Manager: https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html
