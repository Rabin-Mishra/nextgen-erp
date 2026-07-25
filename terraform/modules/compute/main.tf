resource "aws_instance" "nextgen_app_server" {
  ami                  = var.ami_id
  instance_type        = var.instance_type
  key_name             = var.ssh_key_name
  vpc_security_group_ids = [var.security_group_id]

  root_block_device {
    volume_size           = 40
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = false
  }

  tags = {
    Name        = "nextgen-erp-server-${var.environment}"
    Environment = var.environment
    ManagedBy   = "Terraform"
  }
}
